/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import * as vscode from 'vscode';
import * as cli from '../../../src/shared/copilot/copilotCli';
import {
    dotnetPluginAutoInstallKey,
    dotnetPluginCacheKey,
    registerDotnetPlugin,
} from '../../../src/shared/copilot/dotnetPlugin';
import { languageServerOptions } from '../../../src/shared/options';
import { TelemetryEventNames } from '../../../src/shared/telemetryEventNames';

jest.mock('vscode', () => {
    class CancellationError extends Error {}
    class CancellationTokenSource {
        private cancelled = false;
        private readonly listeners = new Set<(event: unknown) => unknown>();
        readonly token: {
            readonly isCancellationRequested: boolean;
            onCancellationRequested(listener: (event: unknown) => unknown): { dispose(): void };
        };

        constructor() {
            const isCancelled = () => this.cancelled;
            this.token = {
                get isCancellationRequested() {
                    return isCancelled();
                },
                onCancellationRequested: (listener) => {
                    this.listeners.add(listener);
                    return { dispose: () => this.listeners.delete(listener) };
                },
            };
        }

        cancel(): void {
            this.cancelled = true;
            for (const listener of this.listeners) {
                listener(undefined);
            }
            this.listeners.clear();
        }

        dispose(): void {
            this.listeners.clear();
        }
    }

    return {
        workspace: {
            getConfiguration: jest.fn(),
            get isTrusted() {
                return true;
            },
        },
        window: { showInformationMessage: jest.fn() },
        env: { openExternal: jest.fn() },
        Uri: { parse: (value: string) => value },
        l10n: { t: (value: string) => value },
        ExtensionMode: { Production: 1, Development: 2, Test: 3 },
        CancellationError,
        CancellationTokenSource,
    };
});
jest.mock('../../../src/shared/options', () => ({
    languageServerOptions: {
        get disableAIFeatures() {
            return false;
        },
    },
}));
jest.mock('../../../src/shared/copilot/copilotCli', () => ({
    findCopilotCliCandidates: jest.fn(),
    runCopilotCli: jest.fn(),
    parsePluginList: jest.fn(),
}));

const find = jest.mocked(cli.findCopilotCliCandidates);
const run = jest.mocked(cli.runCopilotCli);
const parse = jest.mocked(cli.parsePluginList);
const runtime: cli.CopilotCli = { command: 'copilot', source: 'standalone' };
const plugin: cli.CopilotPlugin = { name: 'dotnet', enabled: true, kind: 'installed' };

class MemoryState implements vscode.Memento {
    readonly values = new Map<string, unknown>();
    readonly update = jest.fn(async (key: string, value: unknown) => {
        if (value === undefined) {
            this.values.delete(key);
        } else {
            this.values.set(key, value);
        }
    });
    keys(): readonly string[] {
        return [...this.values.keys()];
    }
    get<T>(key: string): T | undefined;
    get<T>(key: string, fallback: T): T;
    get<T>(key: string, fallback?: T): T | undefined {
        return this.values.has(key) ? (this.values.get(key) as T) : fallback;
    }
}

function fixture() {
    const state = new MemoryState();
    const context = {
        globalState: state,
        extension: { packageJSON: { version: '1.2.3' } },
        subscriptions: new Array<vscode.Disposable>(),
        extensionMode: vscode.ExtensionMode.Production,
    };
    const reporter = { sendTelemetryEvent: jest.fn(), sendTelemetryErrorEvent: jest.fn() };
    const channel = { error: jest.fn(), info: jest.fn(), trace: jest.fn() };
    return { state, context, reporter, channel };
}

type Fixture = ReturnType<typeof fixture>;

async function install(fixture: Fixture) {
    return registerDotnetPlugin(fixture.context, fixture.reporter, fixture.channel);
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((resolvePromise) => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
}

function cliOutput(args: readonly string[]): string {
    if (args[0] === '--version') {
        return "GitHub Copilot CLI 1.0.85.\nRun 'copilot update' to check for updates.\n";
    }
    return args[1] === 'marketplace' && args[2] === 'list' ? '[]' : 'inventory';
}

async function* candidates(...values: cli.CopilotCli[]): AsyncGenerator<cli.CopilotCli> {
    yield* values;
}

beforeEach(() => {
    jest.resetAllMocks();
    jest.useFakeTimers();
    find.mockImplementation(() => candidates(runtime));
    run.mockImplementation(async (_runtime, args) => cliOutput(args));
    parse.mockReturnValue([plugin]);
    jest.mocked(vscode.workspace.getConfiguration).mockReturnValue({
        get: <T>(_section: string, defaultValue?: T) => defaultValue,
    } as vscode.WorkspaceConfiguration);
});

afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
});

describe('Copilot .NET plugin installation', () => {
    test('installs before caching and notifying', async () => {
        const testFixture = fixture();
        const { state, reporter } = testFixture;
        parse.mockReturnValueOnce([]);
        await expect(install(testFixture)).resolves.toBe('installed');
        expect(run.mock.calls.map((call) => call[1])).toEqual([
            ['--version'],
            ['plugin', 'list'],
            ['plugin', 'marketplace', 'list', '--json'],
            ['plugin', 'marketplace', 'add', 'dotnet/skills'],
            ['plugin', 'install', 'dotnet@dotnet-agent-skills'],
        ]);
        expect(state.get(dotnetPluginCacheKey)).toEqual({
            extensionVersion: '1.2.3',
            outcome: 'alreadyInstalled',
            source: 'standalone',
        });
        expect(vscode.window.showInformationMessage).toHaveBeenCalledTimes(1);
        expect(reporter.sendTelemetryEvent).toHaveBeenCalledTimes(1);
        expect(reporter.sendTelemetryEvent).toHaveBeenCalledWith(TelemetryEventNames.CopilotDotnetPlugin, {
            outcome: 'installed',
            source: 'standalone',
            cached: 'false',
        });
        expect(jest.getTimerCount()).toBe(0);
    });

    test('uses an already-registered marketplace without adding it again', async () => {
        const testFixture = fixture();
        parse.mockReturnValueOnce([]);
        run.mockImplementation(async (_runtime, args) =>
            args[1] === 'marketplace' && args[2] === 'list'
                ? '[{"name":"dotnet-agent-skills","source":"GitHub: dotnet/skills","isDefault":false}]'
                : cliOutput(args)
        );
        await install(testFixture);
        expect(run.mock.calls.map((call) => call[1])).toEqual([
            ['--version'],
            ['plugin', 'list'],
            ['plugin', 'marketplace', 'list', '--json'],
            ['plugin', 'install', 'dotnet@dotnet-agent-skills'],
        ]);
    });

    test('continues when marketplace add reports already registered from the expected source', async () => {
        const testFixture = fixture();
        parse.mockReturnValueOnce([]);
        let marketplaceListCount = 0;
        run.mockImplementation(async (_runtime, args) => {
            if (args[1] === 'marketplace' && args[2] === 'list') {
                marketplaceListCount++;
                return marketplaceListCount === 1
                    ? '[]'
                    : '[{"name":"dotnet-agent-skills","source":"GitHub: dotnet/skills","isDefault":false}]';
            }
            if (args[1] === 'marketplace' && args[2] === 'add') {
                throw Object.assign(new Error('Marketplace already registered'), {
                    code: 1,
                    stderr: 'Marketplace "dotnet-agent-skills" already registered',
                });
            }
            return cliOutput(args);
        });

        await expect(install(testFixture)).resolves.toBe('installed');
        expect(run.mock.calls.map((call) => call[1])).toEqual([
            ['--version'],
            ['plugin', 'list'],
            ['plugin', 'marketplace', 'list', '--json'],
            ['plugin', 'marketplace', 'add', 'dotnet/skills'],
            ['plugin', 'marketplace', 'list', '--json'],
            ['plugin', 'install', 'dotnet@dotnet-agent-skills'],
        ]);
    });

    test('reports a conflicting source after marketplace add reports already registered', async () => {
        const testFixture = fixture();
        parse.mockReturnValueOnce([]);
        let marketplaceListCount = 0;
        run.mockImplementation(async (_runtime, args) => {
            if (args[1] === 'marketplace' && args[2] === 'list') {
                marketplaceListCount++;
                return marketplaceListCount === 1
                    ? '[]'
                    : '[{"name":"dotnet-agent-skills","source":"GitHub: example/skills","isDefault":false}]';
            }
            if (args[1] === 'marketplace' && args[2] === 'add') {
                throw Object.assign(new Error('Marketplace already registered'), {
                    code: 1,
                    stderr: 'Marketplace "dotnet-agent-skills" already registered',
                });
            }
            return cliOutput(args);
        });

        await expect(install(testFixture)).resolves.toBe('conflictingMarketplace');
        expect(run).not.toHaveBeenCalledWith(
            runtime,
            ['plugin', 'install', 'dotnet@dotnet-agent-skills'],
            expect.anything()
        );
    });

    test('keeps the original add failure if already-registered marketplace is absent from the recheck', async () => {
        const testFixture = fixture();
        parse.mockReturnValueOnce([]);
        run.mockImplementation(async (_runtime, args) => {
            if (args[1] === 'marketplace' && args[2] === 'list') {
                return '[]';
            }
            if (args[1] === 'marketplace' && args[2] === 'add') {
                throw Object.assign(new Error('Marketplace already registered'), {
                    code: 1,
                    stderr: 'Marketplace "dotnet-agent-skills" already registered',
                });
            }
            return cliOutput(args);
        });

        await expect(install(testFixture)).resolves.toBe('installFailed');
        expect(testFixture.reporter.sendTelemetryErrorEvent.mock.calls[0][1]).toMatchObject({
            operation: 'marketplaceAdd',
            failureReason: 'alreadyRegistered',
        });
    });

    test('caches an unexpected marketplace source as a conflict', async () => {
        const testFixture = fixture();
        const { state, reporter } = testFixture;
        parse.mockReturnValueOnce([]);
        run.mockImplementation(async (_runtime, args) =>
            args[1] === 'marketplace' && args[2] === 'list'
                ? '[{"name":"dotnet-agent-skills","source":"GitHub: example/skills","isDefault":false}]'
                : cliOutput(args)
        );

        await expect(install(testFixture)).resolves.toBe('conflictingMarketplace');
        expect(run.mock.calls.map((call) => call[1])).toEqual([
            ['--version'],
            ['plugin', 'list'],
            ['plugin', 'marketplace', 'list', '--json'],
        ]);
        expect(state.get(dotnetPluginCacheKey)).toEqual({
            extensionVersion: '1.2.3',
            outcome: 'conflictingMarketplace',
            source: 'standalone',
        });
        expect(reporter.sendTelemetryEvent).toHaveBeenCalledWith(TelemetryEventNames.CopilotDotnetPlugin, {
            outcome: 'conflictingMarketplace',
            source: 'standalone',
            cached: 'false',
        });
    });

    test.each(['GitHub Copilot CLI 1.0.84-4.\r\n', 'GitHub Copilot CLI 1.0.85\n'])(
        'allows installation with compatible CLI output %j',
        async (output) => {
            const testFixture = fixture();
            parse.mockReturnValue([]);
            run.mockResolvedValueOnce(output);

            await expect(install(testFixture)).resolves.toBe('installed');
        }
    );

    test('skips an incompatible CLI without caching and retries after an upgrade', async () => {
        const testFixture = fixture();
        const { state, reporter } = testFixture;
        find.mockImplementation(() => candidates({ ...runtime, source: 'app' }));
        parse.mockReturnValue([]);
        run.mockResolvedValueOnce('GitHub Copilot CLI 1.0.84-3.\n');

        await expect(install(testFixture)).resolves.toBe('incompatibleCli');
        expect(run.mock.calls.map((call) => call[1])).toEqual([['--version']]);
        expect(parse).not.toHaveBeenCalled();
        expect(state.update).not.toHaveBeenCalled();
        expect(reporter.sendTelemetryEvent).toHaveBeenCalledTimes(1);
        expect(reporter.sendTelemetryEvent).toHaveBeenCalledWith(TelemetryEventNames.CopilotDotnetPlugin, {
            outcome: 'incompatibleCli',
            source: 'app',
            cached: 'false',
        });
        expect(reporter.sendTelemetryErrorEvent).not.toHaveBeenCalled();

        await expect(install(testFixture)).resolves.toBe('installed');
        expect(state.get(dotnetPluginCacheKey)).toMatchObject({ outcome: 'alreadyInstalled' });
    });

    test('reports an old bare version string as an incompatible CLI', async () => {
        const testFixture = fixture();
        run.mockResolvedValueOnce('0.0.339\nCommit: 66f4dfe\n');

        await expect(install(testFixture)).resolves.toBe('incompatibleCli');
        expect(testFixture.reporter.sendTelemetryErrorEvent).not.toHaveBeenCalled();
    });

    test.each(['private output', 'GitHub Copilot CLI invalid.'])(
        'reports unrecognized version output %j as a version-stage failure',
        async (output) => {
            const testFixture = fixture();
            const { reporter } = testFixture;
            parse.mockReturnValue([]);
            run.mockResolvedValueOnce(output);

            await expect(install(testFixture)).resolves.toBe('installFailed');
            expect(run.mock.calls.map((call) => call[1])).toEqual([['--version']]);
            expect(parse).not.toHaveBeenCalled();
            expect(reporter.sendTelemetryErrorEvent).toHaveBeenCalledWith(
                TelemetryEventNames.CopilotDotnetPluginError,
                {
                    stage: 'version',
                    operation: 'versionParse',
                    cliSource: 'standalone',
                    outcome: 'installFailed',
                    'error.name': 'Error',
                }
            );
            expect(JSON.stringify(reporter.sendTelemetryErrorEvent.mock.calls)).not.toContain('private output');
        }
    );

    test('cached outcome skips discovery and all CLI calls', async () => {
        const outcome = 'conflictingMarketplace';
        const testFixture = fixture();
        const { state, reporter } = testFixture;
        state.values.set(dotnetPluginCacheKey, { extensionVersion: '1.2.3', outcome, source: 'app' });
        await expect(install(testFixture)).resolves.toBe(outcome);
        expect(find).not.toHaveBeenCalled();
        expect(state.update).not.toHaveBeenCalled();
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
        expect(reporter.sendTelemetryEvent).toHaveBeenCalledWith(TelemetryEventNames.CopilotDotnetPlugin, {
            outcome,
            source: 'app',
            cached: 'true',
        });
    });

    test('ignores a cache from another extension version', async () => {
        const testFixture = fixture();
        const { state } = testFixture;
        state.values.set(dotnetPluginCacheKey, {
            extensionVersion: '0.1.0',
            outcome: 'alreadyInstalled',
            source: 'app',
        });
        await install(testFixture);
        expect(find).toHaveBeenCalledTimes(1);
        expect(state.get(dotnetPluginCacheKey)).toEqual({
            extensionVersion: '1.2.3',
            outcome: 'alreadyInstalled',
            source: 'standalone',
        });
    });

    test.each<[cli.CopilotPlugin, string]>([
        [plugin, 'alreadyInstalled'],
        [{ ...plugin, name: 'dotnet@dotnet-agent-skills', enabled: false }, 'alreadyInstalledDisabled'],
        [{ ...plugin, name: 'dotnet@different-marketplace' }, 'conflictingPlugin'],
        [{ ...plugin, kind: 'builtin' }, 'conflictingPlugin'],
    ])('preserves and caches existing plugin %j', async (existing, outcome) => {
        const testFixture = fixture();
        const { state } = testFixture;
        parse.mockReturnValue([existing]);
        await expect(install(testFixture)).resolves.toBe(outcome);
        expect(run.mock.calls.map((call) => call[1])).toEqual([['--version'], ['plugin', 'list']]);
        expect(state.get(dotnetPluginCacheKey)).toMatchObject({ outcome });
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    });

    test('unavailable Copilot stays uncached and is rediscovered on the next activation', async () => {
        const testFixture = fixture();
        const { state, reporter } = testFixture;
        find.mockReturnValueOnce(candidates());
        await expect(install(testFixture)).resolves.toBe('copilotNotAvailable');
        expect(state.update).not.toHaveBeenCalled();
        expect(reporter.sendTelemetryEvent).toHaveBeenCalledWith(TelemetryEventNames.CopilotDotnetPlugin, {
            outcome: 'copilotNotAvailable',
            source: 'none',
            cached: 'false',
        });
        await install(testFixture);
        expect(find).toHaveBeenCalledTimes(2);
        expect(run).toHaveBeenCalledTimes(2);
    });

    test.each([undefined, 'changed diagnostic'])(
        'shim exit 127 reports unavailable regardless of diagnostic %j',
        async (stderr) => {
            const testFixture = fixture();
            const shim: cli.CopilotCli = {
                command: 'C:\\Code\\bin\\copilot-shim\\copilot.exe',
                source: 'standalone',
                isVSCodeShim: true,
            };
            find.mockReturnValueOnce(candidates(shim));
            run.mockRejectedValueOnce(Object.assign(new Error('CLI unavailable'), { code: 127, stderr }));

            await expect(install(testFixture)).resolves.toBe('copilotNotAvailable');
            expect(find).toHaveBeenCalledTimes(1);
            expect(run.mock.calls.map((call) => call[1])).toEqual([['--version']]);
            expect(parse).not.toHaveBeenCalled();
            expect(testFixture.state.update).not.toHaveBeenCalled();
            expect(testFixture.reporter.sendTelemetryErrorEvent).not.toHaveBeenCalled();
            expect(testFixture.reporter.sendTelemetryEvent).toHaveBeenCalledWith(
                TelemetryEventNames.CopilotDotnetPlugin,
                {
                    outcome: 'copilotNotAvailable',
                    source: 'none',
                    cached: 'false',
                }
            );
        }
    );

    test.each<cli.CopilotCliSource>(['standalone', 'app'])(
        'falls back to a %s CLI after a shim reports no CLI',
        async (source) => {
            const testFixture = fixture();
            const shim: cli.CopilotCli = {
                command: 'C:\\Code\\bin\\copilot-shim\\copilot.exe',
                source: 'standalone',
                isVSCodeShim: true,
            };
            const fallback: cli.CopilotCli = { command: 'C:\\Tools\\copilot.exe', source };
            find.mockReturnValueOnce(candidates(shim, fallback));
            run.mockRejectedValueOnce(Object.assign(new Error('CLI unavailable'), { code: 127 }));
            parse.mockReturnValue([]);

            await expect(install(testFixture)).resolves.toBe('installed');
            expect(find).toHaveBeenCalledTimes(1);
            expect(run.mock.calls.map((call) => [call[0], call[1]])).toEqual([
                [shim, ['--version']],
                [fallback, ['--version']],
                [fallback, ['plugin', 'list']],
                [fallback, ['plugin', 'marketplace', 'list', '--json']],
                [fallback, ['plugin', 'marketplace', 'add', 'dotnet/skills']],
                [fallback, ['plugin', 'install', 'dotnet@dotnet-agent-skills']],
            ]);
            expect(testFixture.reporter.sendTelemetryErrorEvent).not.toHaveBeenCalled();
            expect(testFixture.state.get(dotnetPluginCacheKey)).toMatchObject({ outcome: 'alreadyInstalled', source });
        }
    );

    test('uses a VS Code shim that successfully launches a CLI', async () => {
        const testFixture = fixture();
        find.mockImplementation(() => candidates({ ...runtime, isVSCodeShim: true }));

        await expect(install(testFixture)).resolves.toBe('alreadyInstalled');
        expect(find).toHaveBeenCalledTimes(1);
        expect(run.mock.calls.map((call) => call[1])).toEqual([['--version'], ['plugin', 'list']]);
    });

    test('stops discovering candidates once a usable CLI is found', async () => {
        const testFixture = fixture();
        find.mockImplementationOnce(async function* () {
            yield runtime;
            throw new Error('later candidate must not be inspected');
        });

        await expect(install(testFixture)).resolves.toBe('alreadyInstalled');
        expect(testFixture.reporter.sendTelemetryErrorEvent).not.toHaveBeenCalled();
    });

    test('reports discovery errors while advancing past an unavailable shim', async () => {
        const testFixture = fixture();
        find.mockImplementationOnce(async function* () {
            yield { ...runtime, isVSCodeShim: true };
            throw new Error('next candidate unavailable');
        });
        run.mockRejectedValueOnce(Object.assign(new Error('CLI unavailable'), { code: 127 }));

        await expect(install(testFixture)).resolves.toBe('installFailed');
        expect(testFixture.reporter.sendTelemetryErrorEvent.mock.calls[0][1]).toMatchObject({
            stage: 'discovery',
            operation: 'discovery',
            cliSource: 'none',
        });
    });

    test.each([
        [false, 127, 'GitHub Copilot CLI was not found.'],
        [true, 1, 'private CLI failure'],
        [true, 10, 'CLI disabled by policy'],
    ])('preserves launch failures for shim=%s, exit=%s', async (isVSCodeShim, code, stderr) => {
        const testFixture = fixture();
        find.mockImplementation(() => candidates({ ...runtime, isVSCodeShim }));
        run.mockRejectedValueOnce(Object.assign(new Error('CLI failed'), { code, stderr }));

        await expect(install(testFixture)).resolves.toBe('installFailed');
        expect(find).toHaveBeenCalledTimes(1);
        expect(testFixture.reporter.sendTelemetryErrorEvent.mock.calls[0][1]).toMatchObject({
            operation: 'version',
            exitCode: String(code),
        });
        expect(JSON.stringify(testFixture.reporter.sendTelemetryErrorEvent.mock.calls)).not.toContain(stderr);
    });

    test.each(['autoInstallDisabled', 'aiDisabled', 'untrustedWorkspace'])(
        'cheap gate %s precedes the cache',
        async (outcome) => {
            const testFixture = fixture();
            const { state, reporter } = testFixture;
            state.values.set(dotnetPluginCacheKey, {
                extensionVersion: '1.2.3',
                outcome: 'alreadyInstalled',
                source: 'app',
            });
            if (outcome === 'autoInstallDisabled') {
                jest.mocked(vscode.workspace.getConfiguration).mockReturnValue({
                    get: (section: string, defaultValue?: unknown) =>
                        section === dotnetPluginAutoInstallKey ? false : defaultValue,
                } as vscode.WorkspaceConfiguration);
            } else if (outcome === 'aiDisabled') {
                jest.spyOn(languageServerOptions, 'disableAIFeatures', 'get').mockReturnValue(true);
            } else {
                jest.spyOn(vscode.workspace, 'isTrusted', 'get').mockReturnValue(false);
            }
            await expect(install(testFixture)).resolves.toBe(outcome);
            expect(find).not.toHaveBeenCalled();
            expect(state.update).not.toHaveBeenCalled();
            expect(reporter.sendTelemetryEvent).toHaveBeenCalledWith(TelemetryEventNames.CopilotDotnetPlugin, {
                outcome,
                source: 'none',
                cached: 'false',
            });
        }
    );

    test('cache write failure is reported like other installation failures', async () => {
        const testFixture = fixture();
        const { state, reporter } = testFixture;
        parse.mockReturnValueOnce([]);
        state.update.mockRejectedValueOnce(new Error('storage unavailable'));
        await expect(install(testFixture)).resolves.toBe('installFailed');
        expect(reporter.sendTelemetryEvent).toHaveBeenCalledTimes(1);
        expect(reporter.sendTelemetryEvent.mock.calls[0][1]).toMatchObject({ outcome: 'installFailed' });
        expect(reporter.sendTelemetryErrorEvent.mock.calls[0][1]).toMatchObject({
            stage: 'cache',
            operation: 'cache',
            cliSource: 'standalone',
            outcome: 'installFailed',
            'error.name': 'Error',
        });
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    });

    test('uses one overall timeout and cancels a running command', async () => {
        const testFixture = fixture();
        const { state, reporter } = testFixture;
        const started = deferred<vscode.CancellationToken>();
        run.mockImplementation(async (_cli, _args, commandToken) => {
            started.resolve(commandToken);
            return await new Promise<string>((_resolve, reject) => {
                commandToken.onCancellationRequested(() => reject(new vscode.CancellationError()));
            });
        });
        const pending = install(testFixture);
        const commandToken = await started.promise;
        await jest.advanceTimersByTimeAsync(120_000);
        await expect(pending).resolves.toBe('installFailed');
        expect(commandToken.isCancellationRequested).toBe(true);
        expect(state.update).not.toHaveBeenCalled();
        expect(reporter.sendTelemetryErrorEvent.mock.calls[0][1]).toEqual({
            stage: 'version',
            operation: 'version',
            cliSource: 'standalone',
            outcome: 'installFailed',
            'error.name': 'TimeoutError',
        });
        expect(jest.getTimerCount()).toBe(0);
    });

    test('deactivation cancels the running command without reporting a failure', async () => {
        const testFixture = fixture();
        const { context, state, reporter, channel } = testFixture;
        const started = deferred<vscode.CancellationToken>();
        run.mockImplementation(async (_cli, _args, commandToken) => {
            started.resolve(commandToken);
            return await new Promise<string>((_resolve, reject) => {
                commandToken.onCancellationRequested(() => reject(new vscode.CancellationError()));
            });
        });
        const pending = install(testFixture);
        const commandToken = await started.promise;
        context.subscriptions.forEach((subscription) => subscription.dispose());
        await expect(pending).resolves.toBeUndefined();
        expect(commandToken.isCancellationRequested).toBe(true);
        expect(state.update).not.toHaveBeenCalled();
        expect(channel.error).not.toHaveBeenCalled();
        expect(reporter.sendTelemetryEvent).not.toHaveBeenCalled();
        expect(reporter.sendTelemetryErrorEvent).not.toHaveBeenCalled();
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
    });
});

describe('Copilot .NET plugin diagnostic telemetry', () => {
    test.each<[string, string, string, cli.CopilotCliSource]>([
        ['plugin list', 'inventory', 'pluginList', 'standalone'],
        ['--version', 'version', 'version', 'app'],
        ['plugin marketplace list --json', 'marketplace', 'marketplaceList', 'standalone'],
        ['plugin marketplace add dotnet/skills', 'marketplace', 'marketplaceAdd', 'app'],
        ['plugin install dotnet@dotnet-agent-skills', 'install', 'pluginInstall', 'standalone'],
    ])('identifies failed command %s', async (command, stage, operation, source) => {
        const testFixture = fixture();
        find.mockImplementation(() => candidates({ ...runtime, source }));
        parse.mockReturnValue([]);
        run.mockImplementation(async (_cli, args) => {
            if (args.join(' ') === command) {
                throw Object.assign(new Error('private command output'), { code: 23 });
            }
            return cliOutput(args);
        });

        await expect(install(testFixture)).resolves.toBe('installFailed');
        expect(testFixture.state.update).not.toHaveBeenCalled();
        expect(testFixture.reporter.sendTelemetryEvent).toHaveBeenCalledTimes(1);
        expect(testFixture.reporter.sendTelemetryEvent.mock.calls[0][1]).toMatchObject({ outcome: 'installFailed' });
        expect(JSON.stringify(testFixture.reporter.sendTelemetryErrorEvent.mock.calls)).not.toContain('private');
        expect(testFixture.reporter.sendTelemetryErrorEvent).toHaveBeenCalledTimes(1);
        expect(testFixture.reporter.sendTelemetryErrorEvent).toHaveBeenCalledWith(
            TelemetryEventNames.CopilotDotnetPluginError,
            {
                stage,
                operation,
                cliSource: source,
                outcome: 'installFailed',
                'error.name': 'Error',
                exitCode: '23',
                // Errors without stderr still get a fixed reason.
                ...(operation === 'marketplaceAdd' ? { failureReason: 'other' } : {}),
            }
        );
    });

    test.each([
        ['Marketplace "dotnet-agent-skills" already registered', 'alreadyRegistered'],
        ['"git" is not installed or not found on PATH. Install git', 'gitNotFound'],
        [
            'Git cache I/O failed: The process cannot access the file because it is being used by another process. (os error 32)',
            'fileInUse',
        ],
        [
            "Command failed: git clone https://github.com/dotnet/skills.git C:\\Users\\private\nfatal: unable to access 'https://github.com/dotnet/skills.git/': Could not resolve host: github.com",
            'hostNotResolved',
        ],
        [
            'Command failed: git clone\nfatal: could not read Username for https://github.com: terminal prompts disabled',
            'authFailed',
        ],
        ['Command failed: git clone\nfatal: unable to access: SSL certificate problem', 'tlsFailed'],
        ['Command failed: git clone\nfatal: Failed to connect to github.com port 443', 'connectionFailed'],
        ['Command failed: git clone C:\\Users\\private\nfatal: private', 'cloneFailed'],
        ['private unexpected output', 'other'],
    ])('classifies marketplace add stderr %j without sending it', async (stderr, failureReason) => {
        const testFixture = fixture();
        parse.mockReturnValue([]);
        run.mockImplementation(async (_cli, args) => {
            if (args[2] === 'add') {
                throw Object.assign(new Error(`Copilot CLI exited with code 1: ${stderr}`), { code: 1, stderr });
            }
            return cliOutput(args);
        });

        await expect(install(testFixture)).resolves.toBe('installFailed');
        expect(testFixture.reporter.sendTelemetryErrorEvent).toHaveBeenCalledWith(
            TelemetryEventNames.CopilotDotnetPluginError,
            {
                stage: 'marketplace',
                operation: 'marketplaceAdd',
                cliSource: 'standalone',
                outcome: 'installFailed',
                'error.name': 'Error',
                exitCode: '1',
                failureReason,
            }
        );
        expect(JSON.stringify(testFixture.reporter.sendTelemetryErrorEvent.mock.calls)).not.toContain('private');
    });

    test.each([
        ['not JSON: private output', 'marketplaceParse', 'SyntaxError'],
        ['[{"name":"private-marketplace"}]', 'marketplaceValidate', 'Error'],
    ])('distinguishes marketplace parsing and validation for %j', async (output, operation, errorName) => {
        const testFixture = fixture();
        parse.mockReturnValue([]);
        run.mockImplementation(async (_cli, args) =>
            args[1] === 'marketplace' && args[2] === 'list' ? output : cliOutput(args)
        );

        await expect(install(testFixture)).resolves.toBe('installFailed');
        expect(testFixture.reporter.sendTelemetryErrorEvent).toHaveBeenCalledWith(
            TelemetryEventNames.CopilotDotnetPluginError,
            {
                stage: 'marketplace',
                operation,
                cliSource: 'standalone',
                outcome: 'installFailed',
                'error.name': errorName,
            }
        );
    });

    test.each([
        ['discovery', 'discovery', 'none'],
        ['inventory', 'pluginParse', 'standalone'],
    ])('does not treat %s errors as process failures', async (stage, operation, source) => {
        const testFixture = fixture();
        const error = Object.assign(new Error('private path'), { code: 'ENOENT' });
        if (stage === 'discovery') {
            find.mockImplementation(() => {
                throw error;
            });
        } else {
            parse.mockImplementation(() => {
                throw error;
            });
        }
        await expect(install(testFixture)).resolves.toBe('installFailed');
        expect(testFixture.state.update).not.toHaveBeenCalled();
        expect(testFixture.reporter.sendTelemetryEvent).toHaveBeenCalledTimes(1);
        expect(testFixture.reporter.sendTelemetryEvent.mock.calls[0][1]).toMatchObject({ outcome: 'installFailed' });
        expect(testFixture.reporter.sendTelemetryErrorEvent).toHaveBeenCalledWith(
            TelemetryEventNames.CopilotDotnetPluginError,
            {
                stage,
                operation,
                cliSource: source,
                outcome: 'installFailed',
                'error.name': 'Error',
            }
        );
    });

    test.each<[unknown, { processCode?: string; exitCode?: string }]>([
        ['ENOENT', { processCode: 'ENOENT' }],
        ['private-token', { processCode: 'other' }],
        ['1', { processCode: 'other' }],
        [1, { exitCode: '1' }],
        [NaN, { processCode: 'other' }],
        [undefined, {}],
    ])('only emits safe structured properties for code %j', async (code, properties) => {
        const testFixture = fixture();
        const privateData = 'C:\\Users\\private-user https://private.example/repo?token=private-token';
        const error = Object.assign(
            new Error(privateData, {
                cause: Object.assign(new Error(privateData), { code: 'ENOENT' }),
            }),
            {
                code,
                stdout: privateData,
                stderr: privateData,
                path: privateData,
                stack: privateData,
            }
        );
        run.mockRejectedValue(error);

        await expect(install(testFixture)).resolves.toBe('installFailed');
        expect(testFixture.channel.error).toHaveBeenCalledWith('Copilot .NET plugin version failed', error);
        expect(testFixture.reporter.sendTelemetryErrorEvent).toHaveBeenCalledWith(
            TelemetryEventNames.CopilotDotnetPluginError,
            {
                stage: 'version',
                operation: 'version',
                cliSource: 'standalone',
                outcome: 'installFailed',
                'error.name': 'Error',
                ...properties,
            }
        );
        expect(JSON.stringify(testFixture.reporter.sendTelemetryErrorEvent.mock.calls)).not.toContain('private');
        expect(JSON.stringify(testFixture.reporter.sendTelemetryEvent.mock.calls)).not.toContain('private');
    });
});

describe('Copilot .NET plugin registration', () => {
    test('test extension hosts never start automatic plugin operations', async () => {
        const { context, reporter, channel } = fixture();
        context.extensionMode = vscode.ExtensionMode.Test;
        await expect(registerDotnetPlugin(context, reporter, channel)).resolves.toBeUndefined();
        expect(find).not.toHaveBeenCalled();
        context.subscriptions.forEach((subscription) => subscription.dispose());
    });
});
