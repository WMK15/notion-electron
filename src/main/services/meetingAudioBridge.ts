import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const BRIDGE_SINK = 'notion_meeting_bridge_sink';

class MeetingAudioBridge {
	private moduleIds: string[] = [];
	private previousSource: string | null = null;

	public async start(): Promise<void> {
		if (this.moduleIds.length > 0) return;

		const [sinkResult, sourceResult] = await Promise.all([
			execFileAsync('pactl', ['get-default-sink']),
			execFileAsync('pactl', ['get-default-source']),
		]);
		const sink = sinkResult.stdout.trim();
		const source = sourceResult.stdout.trim();
		if (!sink || !source) throw new Error('Could not determine the default audio devices.');

		const loadedModules: string[] = [];
		try {
			loadedModules.push(
				await this.loadModule([
					'module-null-sink',
					`sink_name=${BRIDGE_SINK}`,
					'sink_properties=device.description=Notion_Meeting_Notes',
				]),
			);
			loadedModules.push(
				await this.loadModule([
					'module-loopback',
					`source=${sink}.monitor`,
					`sink=${BRIDGE_SINK}`,
					'latency_msec=60',
				]),
			);
			loadedModules.push(
				await this.loadModule([
					'module-loopback',
					`source=${source}`,
					`sink=${BRIDGE_SINK}`,
					'latency_msec=60',
				]),
			);
			await execFileAsync('pactl', ['set-default-source', `${BRIDGE_SINK}.monitor`]);
			this.moduleIds = loadedModules;
			this.previousSource = source;
		} catch (error) {
			await Promise.all(loadedModules.map((moduleId) => this.unloadModule(moduleId)));
			throw error;
		}
	}

	public async stop(): Promise<void> {
		const moduleIds = this.moduleIds;
		const previousSource = this.previousSource;
		this.moduleIds = [];
		this.previousSource = null;

		if (previousSource) {
			await execFileAsync('pactl', ['set-default-source', previousSource]).catch(() => {});
		}
		await Promise.all(moduleIds.map((moduleId) => this.unloadModule(moduleId)));
	}

	private async loadModule(args: string[]): Promise<string> {
		const { stdout } = await execFileAsync('pactl', ['load-module', ...args]);
		const moduleId = stdout.trim();
		if (!moduleId) throw new Error('PipeWire did not return a bridge module ID.');
		return moduleId;
	}

	private async unloadModule(moduleId: string): Promise<void> {
		await execFileAsync('pactl', ['unload-module', moduleId]).catch(() => {});
	}
}

export default MeetingAudioBridge;
