/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'child_process';
import { constants, existsSync, promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { stripVTControlCharacters } from 'util';
import type { CancellationToken } from 'vscode';

export type CopilotCliSource = 'standalone' | 'app';

export interface CopilotCli {
    command: string;
    source: CopilotCliSource;
    isVSCodeShim?: boolean;
}

export interface CopilotPlugin {
    name: string;
    enabled: boolean;
    kind: 'installed' | 'builtin' | 'external';
}

function platformPath(): typeof path.win32 {
    return os.platform() === 'win32' ? path.win32 : path.posix;
}

function absolute(value: string | undefined): value is string {
    return !!value && platformPath().isAbsolute(value);
}

function environmentPath(name: string): string | undefined {
    // process.env already resolves names case-insensitively on Windows.
    const value = process.env[name];
    return absolute(value) ? value : undefined;
}

// Windows can run .cmd and .bat files only through cmd.exe.
function runsThroughCmd(command: string): boolean {
    return os.platform() === 'win32' && /\.(cmd|bat)$/i.test(command);
}

function pathDirectories(): string[] {
    return (process.env.PATH ?? '')
        .split(platformPath().delimiter)
        .map((directory) => directory.trim().replace(/^"(.*)"$/, '$1'))
        .filter(absolute);
}

// The GitHub Copilot app does not expose the CLI directly; it downloads a pinned build into its cache.
async function discoverAppCli(directories: readonly string[]): Promise<CopilotCli | undefined> {
    const path = platformPath();
    const platform = os.platform();
    const { cache, apps } = getAppCliLocations();

    if (!absolute(cache)) {
        return undefined;
    }

    for (const app of apps) {
        if (!existsSync(app.executable)) {
            continue;
        }

        const metadataPath = path.join(app.resources, 'copilot-sdk', 'cliVersion.d.ts');
        if (!existsSync(metadataPath)) {
            continue;
        }

        const metadata = await fs.readFile(metadataPath, 'utf8');
        // The version becomes a path segment, so only accept one that cannot escape the cache.
        const version = /const COPILOT_CLI_VERSION\s*=\s*"(\d+\.\d+\.\d+[\w.+-]*)";/.exec(metadata)?.[1];
        if (!version) {
            continue;
        }

        const command = path.join(
            cache,
            'github-copilot-sdk',
            'cli',
            version.replace(/[^a-zA-Z0-9._-]/g, '_'),
            platform === 'win32' ? 'copilot.exe' : 'copilot'
        );
        if (existsSync(command)) {
            return { command, source: 'app' };
        }
    }

    return undefined;

    function getAppCliLocations() {
        const home = os.homedir();
        const apps: { executable: string; resources: string }[] = [];
        let cache: string | undefined;

        if (platform === 'win32') {
            cache = environmentPath('LOCALAPPDATA');
            const roots = [
                ...(cache ? [path.join(cache, 'Programs', 'GitHub Copilot')] : []),
                ...['ProgramFiles', 'ProgramFiles(x86)']
                    .map(environmentPath)
                    .filter((root): root is string => root !== undefined)
                    .map((root) => path.join(root, 'GitHub Copilot')),
                ...directories,
            ];

            for (const root of new Set(roots)) {
                apps.push({ executable: path.join(root, 'github.exe'), resources: root });
            }
        } else if (platform === 'darwin') {
            cache = path.join(home, 'Library', 'Caches');

            for (const root of ['/Applications', path.join(home, 'Applications')]) {
                const contents = path.join(root, 'GitHub Copilot.app', 'Contents');
                apps.push({
                    executable: path.join(contents, 'MacOS', 'github'),
                    resources: path.join(contents, 'Resources'),
                });
            }
        } else if (platform === 'linux') {
            cache = environmentPath('XDG_CACHE_HOME') ?? path.join(home, '.cache');
            // Tauri deb/rpm resources use productName, including its spaces. An extracted
            // AppImage's usr/bin + usr/lib layout also works when usr/bin is on PATH.
            for (const bin of new Set(['/usr/bin', '/usr/local/bin', ...directories])) {
                apps.push({
                    executable: path.join(bin, 'github'),
                    resources: path.join(path.dirname(bin), 'lib', 'GitHub Copilot'),
                });
            }
        }

        return { cache, apps };
    }
}

export async function* findCopilotCliCandidates(): AsyncGenerator<CopilotCli> {
    const path = platformPath();
    const platform = os.platform();
    const directories = pathDirectories();

    for (const directory of new Set(directories)) {
        const names = platform === 'win32' ? ['copilot.exe', 'copilot.cmd', 'copilot.bat'] : ['copilot'];
        for (const name of names) {
            const command = path.join(directory, name);
            // cmd.exe expands %VAR%, and !VAR! when delayed expansion is on, even inside quotes.
            // runCopilotCli cannot escape these characters, so skip batch files whose path contains them.
            if (runsThroughCmd(command) && /[%!]/.test(command)) {
                continue;
            }

            let resolved: string;
            try {
                // Match shell PATH lookup: skip entries that are missing, are not files, or
                // cannot be executed, and keep searching later PATH directories.
                if (!(await fs.stat(command)).isFile()) {
                    continue;
                }
                if (platform !== 'win32') {
                    await fs.access(command, constants.X_OK);
                }
                // The CLI may be a symlink, for example /usr/bin/copilot pointing into a VS Code install.
                resolved = await fs.realpath(command);
            } catch {
                continue;
            }

            // VS Code can put its launcher on PATH even when the real CLI is installed.
            // Keep it as a candidate because it forwards to the CLI when available.
            // Resolve symlinks to recognize the shim, but execute the original discovered path.
            // See https://github.com/microsoft/vscode/blob/main/copilot_shim/REQUIREMENTS.md#product-integration.
            const parent = path.dirname(resolved);
            const isVSCodeShim =
                path.basename(parent).toLowerCase() === 'copilot-shim' &&
                path.basename(path.dirname(parent)).toLowerCase() === 'bin';
            yield { command, source: 'standalone', isVSCodeShim };
        }
    }

    const app = await discoverAppCli(directories);
    if (app) {
        yield app;
    }
}

export async function runCopilotCli(
    cli: CopilotCli,
    args: readonly string[],
    token: CancellationToken
): Promise<string> {
    const controller = new AbortController();
    const cancellation = token.onCancellationRequested(() => controller.abort());

    try {
        if (token.isCancellationRequested) {
            controller.abort();
        }

        controller.signal.throwIfAborted();
        // With `shell`, Node passes the command and arguments to cmd.exe without escaping.
        // Quoting the path makes spaces and characters such as & and ^ literal, and Windows paths
        // cannot contain quotes. Discovery skips paths with % or !, which cmd.exe expands even inside
        // quotes. Callers pass only fixed arguments without spaces or cmd.exe metacharacters.
        const shell = runsThroughCmd(cli.command);
        return await new Promise<string>((resolve, reject) => {
            const child = execFile(
                shell ? `"${cli.command}"` : cli.command,
                [...args],
                {
                    windowsHide: true,
                    shell,
                    cwd: os.homedir(),
                    env: process.env,
                    signal: controller.signal,
                },
                (error, stdout, stderr) => {
                    if (!error) {
                        resolve(stdout);
                    } else if (controller.signal.aborted) {
                        reject(controller.signal.reason);
                    } else if (typeof error.code === 'number' || error.signal) {
                        const message = `Copilot CLI exited with code ${error.code}, signal ${error.signal}: ${stderr}`;
                        // Preserve the structured code because telemetry deliberately does not inspect error causes.
                        // Keep stderr separate so callers can classify it without parsing the message.
                        const failure = Object.assign(new Error(message, { cause: error }), {
                            code: error.code,
                            stderr,
                        });
                        reject(failure);
                    } else {
                        reject(error);
                    }
                }
            );
            child.stdin?.end();
        });
    } finally {
        cancellation.dispose();
    }
}

const sections: [RegExp, CopilotPlugin['kind']][] = [
    [/^Installed plugins:$/i, 'installed'],
    [/^Built-in Plugins \(bundled with the CLI\):$/i, 'builtin'],
    [/^External Plugins \(via --plugin-dir\):$/i, 'external'],
];

export function parsePluginList(output: string): CopilotPlugin[] {
    const plugins: CopilotPlugin[] = [];
    let kind: CopilotPlugin['kind'] | undefined;
    let recognized = false;

    for (const line of stripVTControlCharacters(output).split(/\r?\n/)) {
        const text = line.trim();
        const heading = sections.find(([pattern]) => pattern.test(text))?.[1];
        if (heading || text === 'No plugins installed.') {
            kind = heading;
            recognized = true;
            continue;
        }

        // The name is passed back to the CLI as an argument, so it must not look like a flag.
        const entry = /^• ([a-zA-Z0-9][\w.-]*(?:@[a-zA-Z0-9][\w.-]*)?)(?: \(v[\w.+-]+\))?( \[disabled\])?$/.exec(text);
        if (kind && entry) {
            plugins.push({ name: entry[1], enabled: !entry[2], kind });
        }
    }

    if (!recognized) {
        // Report a CLI output format change instead of silently reinstalling or skipping removal.
        throw new Error('Unrecognized Copilot plugin inventory');
    }

    return plugins;
}
