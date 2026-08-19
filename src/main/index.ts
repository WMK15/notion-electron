import { app, dialog, screen, session, BaseWindow, BrowserWindow, Menu } from 'electron';
import Store from 'electron-store';
import EventEmitter from 'node:events';
import type { Message } from 'd-bus-message-protocol';
import pkg from '../../package.json';
import optionsConfig from '../../options.json';
import TabService from './services/tabs';
import WindowPositionService from './services/windowPosition';
import TrayService from './services/tray';
import ContextMenuService from './services/contextMenu';
import OptionsService from './services/options';
import UpdateService from './services/update';
import ChangelogService from './services/changelog';
import NotificationService from './services/notifications';
import ThemeService from './services/theme';
import MeetingDetectionService from './services/meetingDetection';
import MeetingAudioBridge from './services/meetingAudioBridge';
import { createMonitorBus } from './lib/dbus';
import { registerMainWindowLifecycle, registerOptionsWindowLifecycle } from './lib/windowLifecycle';
import { resolveAsset, resolvePreload, loadRendererPage } from './lib/resources';
import { TITLEBAR_HEIGHT, DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT } from '../shared/constants';
import type { OptionsConfig, StoreSchema } from './types';

let mainWindow: BaseWindow | null = null;
const store = new Store<StoreSchema>();
const mainBus = new EventEmitter();
const optionsService = new OptionsService(store, optionsConfig as OptionsConfig, mainBus);
const themeService = new ThemeService(optionsService);

function isNotionOrigin(url: string): boolean {
	try {
		const hostname = new URL(url).hostname;
		return (
			hostname === 'notion.com' ||
			hostname.endsWith('.notion.com') ||
			hostname === 'notion.so' ||
			hostname.endsWith('.notion.so')
		);
	} catch {
		return false;
	}
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
	process.exit(0);
} else {
	app.on('second-instance', () => {
		if (mainWindow) {
			if (mainWindow.isMinimized()) mainWindow.restore();
			mainWindow.show();
			mainWindow.focus();
		}
	});

	let themeProxyPromise: Promise<unknown> = Promise.resolve();
	let dBusMonitorDisconnect: () => void = () => {};
	let onDBusSignal: (signalName: string, callback: (message: Message) => void) => void = () => {};

	createMonitorBus({
		requestedName: pkg.dbus.name,
		onError: (error) => console.error('D-Bus Monitor Error:', error),
	})
		.then(({ dBus, disconnect, addSignalListener }) => {
			themeProxyPromise = themeService.queryColorScheme(dBus);
			dBusMonitorDisconnect = disconnect;
			onDBusSignal = addSignalListener;
		})
		.catch((error) => {
			console.error('Failed to connect to D-Bus:', error);
		})
		.finally(() => {
			Promise.all([themeProxyPromise, app.whenReady()]).then(([dBusColorScheme]) => {
				session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
					return permission === 'media' && isNotionOrigin(requestingOrigin);
				});
				session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
					callback(
						(permission === 'media' || permission === 'display-capture') &&
							isNotionOrigin(details.requestingUrl),
					);
				});
				Menu.setApplicationMenu(null);
				themeService.applyThemeSource();
				const bgColor = themeService.resolveBackgroundColor(dBusColorScheme);

				const windowPositionService = new WindowPositionService(store);
				const savedPosition = windowPositionService.getPosition();

				mainWindow = new BaseWindow({
					title: 'Notion Electron',
					minWidth: DEFAULT_WINDOW_WIDTH,
					minHeight: DEFAULT_WINDOW_HEIGHT,
					width: savedPosition.bounds.width,
					height: savedPosition.bounds.height,
					titleBarStyle: 'hidden',
					icon: resolveAsset('icons/desktop.png'),
					show: optionsService.getOption('general-show-window-on-start'),
					titleBarOverlay: {
						color: bgColor,
						height: TITLEBAR_HEIGHT,
					},
					backgroundColor: bgColor,
				});

				windowPositionService.subscribeToPositionChange(mainWindow);

				const tabService = new TabService(mainWindow, optionsService, store, mainBus);
				registerMainWindowLifecycle(mainWindow, {
					shouldHideToTray: () => optionsService.getOption('hide-to-tray'),
					shouldHideOnClose: () => optionsService.getOption('hide-window-on-close'),
					onBeforeQuit: () => dBusMonitorDisconnect(),
				});

				setTimeout(function initApp() {
					if (!mainWindow) return;
					const optionsWindow = new BrowserWindow({
						minWidth: DEFAULT_WINDOW_WIDTH,
						minHeight: DEFAULT_WINDOW_HEIGHT,
						width: screen.getPrimaryDisplay().workAreaSize.width * 0.5,
						height: screen.getPrimaryDisplay().workAreaSize.height * 0.5,
						show: false,
						parent: mainWindow,
						webPreferences: {
							spellcheck: false,
							preload: resolvePreload('options.cjs'),
						},
						title: 'Notion Electron Options',
						icon: resolveAsset('icons/desktop.png'),
						backgroundColor: bgColor,
					});
					loadRendererPage(optionsWindow, 'options');
					registerOptionsWindowLifecycle(optionsWindow);

					const notificationService = new NotificationService();
					const changelogService = new ChangelogService(pkg.repository.owner, pkg.repository.name);
					const updateService = new UpdateService(
						optionsWindow,
						notificationService,
						changelogService,
						store,
						optionsService,
					);
					const trayService = new TrayService(mainWindow, optionsWindow);
					// TODO: convert to function
					// eslint-disable-next-line @typescript-eslint/no-unused-vars
					const contextMenuService = new ContextMenuService(mainWindow, tabService, mainBus);
					const meetingAudioBridge = new MeetingAudioBridge();
					const openMeetingNotes = async (): Promise<void> => {
						const bridgeStarted = await meetingAudioBridge.start().then(
							() => true,
							() => false,
						);
						if (!bridgeStarted && mainWindow) {
							await dialog.showMessageBox(mainWindow, {
								type: 'warning',
								title: 'System audio unavailable',
								message: 'Notion will capture microphone audio only.',
								detail: 'The PipeWire audio bridge could not be started. Check that PipeWire and its PulseAudio compatibility service are running.',
								buttons: ['Continue'],
								noLink: true,
							});
						}
						const opened = await tabService.openMeetingNotes();
						if (!opened && mainWindow) {
							await dialog.showMessageBox(mainWindow, {
								type: 'warning',
								title: 'Meeting Notes unavailable',
								message: 'Could not open a new AI Meeting Note.',
								detail: 'Check that AI Meeting Notes is enabled for this Business or Enterprise workspace, then reload Notion.',
								buttons: ['Continue'],
								noLink: true,
							});
						}
						if (mainWindow && opened) {
							mainWindow.show();
							mainWindow.focus();
						}
					};
					const meetingDetectionService = new MeetingDetectionService({
						onMeetingDetected: ({ name }) => {
							if (!tabService.hasMeetingNotesAvailable()) return;
							dialog
								.showMessageBox(mainWindow!, {
									type: 'info',
									title: 'Meeting detected',
									message: `${name} is using your microphone.`,
									detail: 'Open Notion AI Meeting Notes when you are ready. The audio bridge combines your microphone with call audio; recording will not start automatically.',
									buttons: ['Open Meeting Notes', 'Not now'],
									defaultId: 0,
									cancelId: 1,
									noLink: true,
								})
								.then(({ response }) => {
									if (response === 0) openMeetingNotes().catch(() => {});
								})
								.catch(() => {});
						},
						onMeetingEnded: () => {
							meetingAudioBridge.stop().catch(() => {});
						},
					});
					meetingDetectionService.start();

					optionsService.setOptionsWindow(optionsWindow);
					mainWindow.on('closed', () => {
						meetingDetectionService.dispose();
						meetingAudioBridge.stop().catch(() => {});
					});

					updateService.on('update-available', trayService.onUpdateAvailable);
					updateService.on('update-not-available', trayService.onUpdateNotAvailable);

					onDBusSignal('Options', () => {
						optionsWindow.webContents.send('show-tab', 'options');
						optionsWindow.show();
					});

					onDBusSignal('Updates', () => {
						optionsWindow.webContents.send('show-tab', 'updates');
						optionsWindow.show();
					});

					onDBusSignal('About', () => {
						optionsWindow.webContents.send('show-tab', 'about');
						optionsWindow.show();
					});
				}, 1); // Guaranteed to run on next tick despite engine optimizations
				windowPositionService.restorePosition(mainWindow);
			});
		});
}
