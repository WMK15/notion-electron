import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const POLL_INTERVAL_MS = 2000;

interface PipeWireNode {
	type?: string;
	info?: {
		state?: string;
		props?: Record<string, unknown>;
	};
}

export interface MeetingProcess {
	name: string;
}

export interface MeetingDetectionCallbacks {
	onMeetingDetected: (meeting: MeetingProcess) => void;
	onMeetingEnded: () => void;
}

function isPipeWireNode(value: unknown): value is PipeWireNode {
	return typeof value === 'object' && value !== null && 'info' in value;
}

function getNodeName(node: PipeWireNode): string {
	const props = node.info?.props;
	const values = ['application.name', 'node.name', 'media.name', 'application.process.binary'];
	const name = values
		.map((key) => props?.[key])
		.find((value): value is string => typeof value === 'string' && value.length > 0);
	return name ?? 'Another application';
}

function isIgnoredNode(node: PipeWireNode): boolean {
	return /notion|loopback/i.test(getNodeName(node));
}

class MeetingDetectionService {
	private timer: NodeJS.Timeout | null = null;
	private checkInProgress = false;
	private meetingDetected = false;
	private callbacks: MeetingDetectionCallbacks;

	constructor(callbacks: MeetingDetectionCallbacks) {
		this.callbacks = callbacks;
	}

	public start(): void {
		if (this.timer) return;
		this.check().catch(() => {});
		this.timer = setInterval(() => {
			this.check().catch(() => {});
		}, POLL_INTERVAL_MS);
	}

	public dispose(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	private async check(): Promise<void> {
		if (this.checkInProgress) return;
		this.checkInProgress = true;

		try {
			const { stdout } = await execFileAsync('pw-dump', ['--no-colors'], { maxBuffer: 2_000_000 });
			const nodes = JSON.parse(stdout) as unknown;
			const activeNode = Array.isArray(nodes)
				? nodes.find(
						(node): node is PipeWireNode =>
							isPipeWireNode(node) &&
							node.type === 'PipeWire:Interface:Node' &&
							node.info?.state === 'running' &&
							node.info.props?.['media.class'] === 'Stream/Input/Audio' &&
							!isIgnoredNode(node),
					)
				: undefined;

			if (activeNode) {
				if (!this.meetingDetected) {
					this.meetingDetected = true;
					this.callbacks.onMeetingDetected({ name: getNodeName(activeNode) });
				}
			} else {
				if (this.meetingDetected) {
					this.meetingDetected = false;
					this.callbacks.onMeetingEnded();
				}
			}
		} catch {
			// PipeWire is optional. Detection remains disabled when it is unavailable.
		} finally {
			this.checkInProgress = false;
		}
	}
}

export default MeetingDetectionService;
