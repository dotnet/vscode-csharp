/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, spawn, SpawnOptions } from 'child_process';
import { existsSync } from 'fs';
import * as path from 'path';

export function ownedCleanupCommand(
    platform: string,
    pid: number,
    force: boolean
): { group: number; signal: 'SIGTERM' | 'SIGKILL' } {
    if (!Number.isInteger(pid) || pid < 1) {
        throw new Error('Owned cleanup requires an exact positive PID.');
    }
    if (platform !== 'darwin' && platform !== 'linux') {
        throw new Error(`Unsupported owned-process cleanup platform: ${platform}`);
    }
    return { group: -pid, signal: force ? ('SIGKILL' as const) : ('SIGTERM' as const) };
}

export function ownedSpawnOptions(platform: string) {
    return { detached: platform !== 'win32', windowsHide: true, shell: false };
}

const jobFailureExitCode = 1879048193;

function quoteWindowsArgument(argument: string): string {
    return `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&')}"`;
}

function spawnWindowsJob(command: string, args: string[], options: SpawnOptions): ChildProcess {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot || !path.isAbsolute(systemRoot) || !path.isAbsolute(command)) {
        throw new Error('Owned Windows launch requires absolute SystemRoot and helper executable paths.');
    }
    const shell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const launcher = path.join(__dirname, 'windowsOwnedProcess.ps1');
    const script = existsSync(launcher)
        ? launcher
        : path.resolve(__dirname, '../../../../tasks/debugger/prototype/windowsOwnedProcess.ps1');
    const stdio = Array.isArray(options.stdio) ? options.stdio : [options.stdio, options.stdio, options.stdio];
    return spawn(shell, ['-NoProfile', '-NonInteractive', '-File', script], {
        ...options,
        ...ownedSpawnOptions('win32'),
        stdio: ['pipe', stdio[1] ?? 'pipe', stdio[2] ?? 'pipe'],
        env: {
            ...(options.env ?? process.env),
            VSCODE_CSHARP_OWNED_PROCESS_LAUNCH: JSON.stringify({
                application: command,
                commandLine: [command, ...args].map(quoteWindowsArgument).join(' '),
            }),
        },
    });
}

export function windowsJobStopped(child: ChildProcess): boolean {
    return Number.isInteger(child.exitCode) && child.exitCode !== jobFailureExitCode && child.signalCode === null;
}

const windowsJobClosed = new WeakMap<ChildProcess, Promise<void>>();

export async function stopOwned(child: ChildProcess, platform = process.platform): Promise<void> {
    if (!child.pid) {
        return;
    }
    if (platform === 'win32') {
        const closed = windowsJobClosed.get(child);
        if (!closed || !child.stdin) {
            throw new Error('Cannot clean up a Windows helper that was not launched in an owned Job Object.');
        }
        child.stdin.destroy();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                closed,
                new Promise<never>((_, reject) => {
                    timeout = setTimeout(() => {
                        child.kill(); // Uses the launcher handle; closing it also closes the job.
                        reject(new Error('Timed out waiting for the owned Windows Job Object to drain.'));
                    }, 10000);
                }),
            ]);
        } finally {
            clearTimeout(timeout);
        }
        if (!windowsJobStopped(child)) {
            throw new Error(
                `Windows Job Object cleanup not confirmed (launcher ${child.exitCode}/${child.signalCode}).`
            );
        }
        return;
    }

    // A POSIX group can retain descendants after its leader exits; signal only our detached group.
    const terminate = (force: boolean) => {
        const { group, signal } = ownedCleanupCommand(platform, child.pid!, force);
        try {
            process.kill(group, signal);
        } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
                throw error;
            }
        }
    };
    terminate(false);
    if (child.exitCode !== null || child.signalCode !== null) {
        terminate(true);
        return;
    }
    await new Promise<void>((resolve) => {
        const onClose = () => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            child.removeListener('close', onClose);
            resolve();
        }, 3000);
        child.once('close', onClose);
        if (child.exitCode !== null || child.signalCode !== null) {
            child.removeListener('close', onClose);
            clearTimeout(timer);
            resolve();
        }
    });
    terminate(true);
}

export class OwnedProcesses {
    readonly children: ChildProcess[] = [];
    private stopping?: Promise<void>;
    private interrupted = false;
    private readonly signalHandler = () => {
        this.interrupted = true;
        console.error(
            'Prototype interrupted: stopping owned helper process trees; run remains incomplete unless finalized.'
        );
        void this.stop()
            .then(() => {
                process.exitCode = 130;
            })
            .catch((error) => {
                console.error('Owned cleanup failed:', error);
                process.exitCode = 1;
            });
    };
    constructor() {
        process.once('SIGINT', this.signalHandler);
        process.once('SIGTERM', this.signalHandler);
    }
    spawn(command: string, args: string[], options: SpawnOptions = {}) {
        if (this.interrupted || this.stopping) {
            throw new Error('Owned launcher is stopping; no new helpers may be spawned.');
        }
        const child =
            process.platform === 'win32'
                ? spawnWindowsJob(command, args, options)
                : spawn(command, args, { ...options, ...ownedSpawnOptions(process.platform) });
        if (process.platform === 'win32') {
            windowsJobClosed.set(child, new Promise<void>((resolve) => child.once('close', () => resolve())));
        }
        child.on('error', (error) => console.error(`Owned helper ${command} could not start:`, error));
        this.children.push(child);
        return child;
    }
    async stop(): Promise<void> {
        this.stopping ??= (async () => {
            const errors: unknown[] = [];
            for (const child of [...this.children].reverse()) {
                try {
                    await stopOwned(child);
                } catch (error) {
                    console.error(`Failed to stop owned PID ${child.pid}:`, error);
                    errors.push(error);
                }
            }
            if (errors.length) {
                throw new AggregateError(errors, 'Owned process cleanup failed; every helper was attempted.');
            }
        })();
        return this.stopping;
    }
    dispose(): void {
        process.removeListener('SIGINT', this.signalHandler);
        process.removeListener('SIGTERM', this.signalHandler);
    }
}
