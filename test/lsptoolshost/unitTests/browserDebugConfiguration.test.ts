/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as cp from 'child_process';
import { ChromeBrowserFinder, EdgeBrowserFinder } from '@vscode/js-debug-browsers';
import { BlazorDebugConfigurationProvider } from '../../../src/razor/src/blazorDebug/blazorDebugConfigurationProvider';
import { BaseVsDbgConfigurationProvider } from '../../../src/shared/configurationProvider';
import { PlatformInformation } from '../../../src/shared/platform';
import { setExtensionPath } from '../../../src/common';
import { getNullChannel, getWorkspaceConfiguration } from '../../fakes';

jest.mock('vscode', () => {
    const { getFakeVsCode, getNullChannel, getWorkspaceConfiguration } =
        jest.requireActual<typeof import('../../fakes')>('../../fakes');
    const fake = getFakeVsCode();
    return {
        ...fake,
        UIKind: { Desktop: 1, Web: 2 },
        window: { ...fake.window, createOutputChannel: jest.fn(getNullChannel) },
        workspace: {
            ...fake.workspace,
            getWorkspaceFolder: jest.fn(),
            getConfiguration: jest.fn(getWorkspaceConfiguration),
        },
        extensions: { ...fake.extensions, getExtension: jest.fn() },
        commands: { executeCommand: jest.fn(async () => ({ dotnetPath: '/dotnet/dotnet' })) },
        debug: {
            startDebugging: jest.fn(async () => true),
            stopDebugging: jest.fn(async () => undefined),
            onDidStartDebugSession: jest.fn(() => ({ dispose: jest.fn() })),
            onDidTerminateDebugSession: jest.fn(() => ({ dispose: jest.fn() })),
            onDidReceiveDebugSessionCustomEvent: jest.fn(() => ({ dispose: jest.fn() })),
        },
    };
});

jest.mock('fs', () => ({
    ...jest.requireActual<typeof import('fs')>('fs'),
    existsSync: jest.fn(() => true),
}));

jest.mock('child_process', () => {
    const { EventEmitter } = jest.requireActual<typeof import('events')>('events');
    const { PassThrough } = jest.requireActual<typeof import('stream')>('stream');
    return {
        ...jest.requireActual<typeof import('child_process')>('child_process'),
        spawn: jest.fn(() => {
            const stdout = new PassThrough();
            queueMicrotask(() => {
                stdout.write(
                    'Listening iCorDebug on: 6001\nWaiting for browser on: 6002\nNow listening on: http://127.0.0.1:6003\n'
                );
            });
            return Object.assign(new EventEmitter(), { stdout, stderr: new PassThrough() });
        }),
    };
});

describe('Browser debug configuration', () => {
    const workspacePath = path.resolve('testWorkspace');
    const program = path.join(workspacePath, 'bin', 'App.dll');
    const assetsPath = path.join(workspacePath, 'wwwroot', '_framework');
    const folder: vscode.WorkspaceFolder = { name: 'App', uri: vscode.Uri.file(workspacePath), index: 0 };
    const logger: vscode.LogOutputChannel = {
        ...getNullChannel(),
        replace: jest.fn(),
        show: jest.fn(),
        logLevel: 3,
        onDidChangeLogLevel: () => ({ dispose: jest.fn() }),
        trace: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    };
    let workspaceProvider: BaseVsDbgConfigurationProvider;
    beforeEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
        setExtensionPath(workspacePath);
        jest.mocked(fs.existsSync).mockReturnValue(true);
        jest.mocked(vscode.workspace.getConfiguration).mockImplementation(getWorkspaceConfiguration);
        jest.mocked(vscode.debug.startDebugging).mockImplementation(async (_folder, configuration) => {
            if (typeof configuration !== 'string' && configuration.coreClrMobileDebuggerOptions?.token) {
                queueMicrotask(() =>
                    publishNativeBridgeEvent(
                        'dotnet/browserBridgeReady',
                        {
                            token: configuration.coreClrMobileDebuggerOptions.token,
                            success: true,
                            browserPort: configuration.coreClrMobileDebuggerOptions.port,
                            inspectUri: 'ws://127.0.0.1:6300/{browserInspectUriPath}',
                        },
                        configuration
                    )
                );
            }
            return true;
        });
        jest.spyOn(BlazorDebugConfigurationProvider, 'isCoreClrRuntime').mockResolvedValue(true);
        workspaceProvider = new BaseVsDbgConfigurationProvider(new PlatformInformation('darwin', 'arm64'), logger);
        jest.spyOn(workspaceProvider, 'isDotnetWorkspaceConfigurationProvider').mockReturnValue(true);
        jest.spyOn(workspaceProvider, 'getNet9WasmAssetsPathAndProgram').mockResolvedValue([
            path.dirname(program),
            program,
        ]);
    });

    test('browser auto-detection probes Edge before Chrome', async () => {
        const edgeFinder = jest.spyOn(EdgeBrowserFinder.prototype, 'findAll').mockResolvedValue([]);
        const chromeFinder = jest.spyOn(ChromeBrowserFinder.prototype, 'findAll').mockResolvedValue([]);
        jest.spyOn(vscode.window, 'showErrorMessage').mockResolvedValue(undefined);

        await BlazorDebugConfigurationProvider.determineBrowserType();

        expect(edgeFinder).toHaveBeenCalled();
        expect(chromeFinder).toHaveBeenCalled();
        expect(edgeFinder.mock.invocationCallOrder[0]).toBeLessThan(chromeFinder.mock.invocationCallOrder[0]);
    });

    async function createBlazorManagedConfiguration(
        dotNetConfig: object = {},
        nativeBridge = true
    ): Promise<vscode.DebugConfiguration> {
        const provider = new BlazorDebugConfigurationProvider(logger, vscode);
        await provider.resolveDebugConfiguration(undefined, {
            name: 'Browser App',
            type: 'blazorwasm',
            request: 'launch',
            projectPath: path.join(workspacePath, 'App.csproj'),
            cwd: workspacePath,
            browser: 'chrome',
            url: 'http://localhost:5000',
            nativeBrowserBridge: nativeBridge ? { adapterSupportsReadyEvent: true, browserPort: 6002 } : undefined,
            dotNetConfig,
        });
        const managedArg = jest.mocked(vscode.debug.startDebugging).mock.calls[0]?.[1];
        const managed = typeof managedArg === 'object' ? managedArg : undefined;
        if (typeof managed !== 'object') {
            throw new Error('Blazor did not start a managed debug configuration.');
        }
        return managed;
    }

    function publishNativeBridgeEvent(event: string, body: object, configuration: vscode.DebugConfiguration): void {
        const session = {
            id: 'native-session',
            name: configuration.name,
            type: configuration.type,
            configuration,
        } as vscode.DebugSession;
        for (const [listener] of jest.mocked(vscode.debug.onDidStartDebugSession).mock.calls) {
            listener(session);
        }
        for (const [listener] of jest.mocked(vscode.debug.onDidReceiveDebugSessionCustomEvent).mock.calls) {
            listener({ session, event, body });
        }
    }

    test('native bridge starts Concord before js-debug and never launches BrowserDebugHost', async () => {
        let managedConfiguration: vscode.DebugConfiguration | undefined;
        jest.mocked(vscode.debug.startDebugging).mockImplementation(async (_folder, configuration) => {
            if (typeof configuration !== 'string' && configuration.coreClrMobileDebuggerOptions?.token) {
                managedConfiguration = configuration;
                queueMicrotask(() => {
                    publishNativeBridgeEvent(
                        'dotnet/browserBridgeReady',
                        {
                            token: configuration.coreClrMobileDebuggerOptions.token,
                            success: true,
                            browserPort: 6200,
                            inspectUri: 'ws://127.0.0.1:6300/{browserInspectUriPath}',
                        },
                        configuration
                    );
                });
            }
            return true;
        });

        const provider = new BlazorDebugConfigurationProvider(logger, vscode);
        const browser = await provider.resolveDebugConfiguration(undefined, {
            name: 'Native browser app',
            type: 'blazorwasm',
            request: 'attach',
            projectPath: path.join(workspacePath, 'App.csproj'),
            cwd: workspacePath,
            browser: 'chrome',
            url: 'http://localhost:5000',
            nativeBrowserBridge: { adapterSupportsReadyEvent: true, browserPort: 6200, targetId: 'target-1' },
            dotNetConfig: { program, coreClrMobileDebuggerOptions: { assetsPath } },
        });
        const resolvedManaged = await workspaceProvider.resolveDebugConfigurationWithSubstitutedVariables(
            folder,
            managedConfiguration!
        );

        expect(cp.spawn).not.toHaveBeenCalled();
        expect(resolvedManaged?.type).toBe('coreclr_wasm');
        expect(resolvedManaged?.coreClrMobileDebuggerOptions.port).toBe(6200);
        expect(managedConfiguration?.remoteBrowserBridge).toBeUndefined();
        expect(managedConfiguration?.coreClrMobileDebuggerOptions).toEqual({
            assetsPath,
            ip: '127.0.0.1',
            port: 6200,
            platform: `browser;${process.arch}`,
            isServer: false,
            token: expect.any(String),
            appUrl: 'http://localhost:5000',
            targetId: 'target-1',
        });
        expect(browser).toMatchObject({
            type: 'pwa-chrome',
            port: 6200,
            inspectUri: 'ws://127.0.0.1:6300/{browserInspectUriPath}',
        });
        expect(jest.mocked(vscode.debug.startDebugging).mock.calls[0][1]).toBe(managedConfiguration);
    });

    test('native bridge waits for required local metadata before launching js-debug', async () => {
        let managedConfiguration: vscode.DebugConfiguration | undefined;
        let publishMetadata: (() => void) | undefined;
        jest.mocked(vscode.debug.startDebugging).mockImplementation(async (_folder, configuration) => {
            if (typeof configuration !== 'string' && configuration.coreClrMobileDebuggerOptions?.token) {
                managedConfiguration = configuration;
                queueMicrotask(() => {
                    publishNativeBridgeEvent(
                        'dotnet/browserBridgeReady',
                        {
                            token: configuration.coreClrMobileDebuggerOptions.token,
                            success: true,
                            browserPort: 6201,
                            inspectUri: 'ws://127.0.0.1:6301/{browserInspectUriPath}',
                        },
                        configuration
                    );
                    publishMetadata = () =>
                        publishNativeBridgeEvent(
                            'dotnet/localMetadataReady',
                            {
                                token: configuration.localMetadataPreloadToken,
                                success: true,
                                metadataCount: 12,
                            },
                            configuration
                        );
                });
            }
            return true;
        });

        const provider = new BlazorDebugConfigurationProvider(logger, vscode);
        let settled = false;
        const result = provider
            .resolveDebugConfiguration(undefined, {
                name: 'Native metadata app',
                type: 'blazorwasm',
                request: 'attach',
                projectPath: path.join(workspacePath, 'App.csproj'),
                browser: 'edge',
                url: 'http://localhost:5000',
                nativeBrowserBridge: {
                    adapterSupportsReadyEvent: true,
                    browserPort: 6201,
                    preloadLocalMetadata: true,
                },
                dotNetConfig: { program, coreClrMobileDebuggerOptions: { assetsPath } },
            })
            .then((value) => {
                settled = true;
                return value;
            });
        await new Promise((resolve) => setImmediate(resolve));
        expect(settled).toBe(false);
        expect(managedConfiguration?.localMetadataPreloadToken).toEqual(expect.any(String));

        publishMetadata?.();
        await expect(result).resolves.toMatchObject({ port: 6201 });
    });

    test('native bridge failure is propagated without managed fallback', async () => {
        jest.mocked(vscode.debug.startDebugging).mockImplementation(async (_folder, configuration) => {
            if (typeof configuration !== 'string' && configuration.coreClrMobileDebuggerOptions?.token) {
                queueMicrotask(() => {
                    publishNativeBridgeEvent(
                        'dotnet/browserBridgeReady',
                        {
                            token: configuration.coreClrMobileDebuggerOptions.token,
                            success: false,
                            error: 'native preparation failed',
                        },
                        configuration
                    );
                });
            }
            return true;
        });

        const provider = new BlazorDebugConfigurationProvider(logger, vscode);
        await expect(
            provider.resolveDebugConfiguration(undefined, {
                name: 'Native failure',
                type: 'blazorwasm',
                request: 'attach',
                projectPath: path.join(workspacePath, 'App.csproj'),
                browser: 'edge',
                nativeBrowserBridge: { adapterSupportsReadyEvent: true, browserPort: 6202 },
                dotNetConfig: { program, coreClrMobileDebuggerOptions: { assetsPath } },
            })
        ).rejects.toThrow('native preparation failed');
        expect(cp.spawn).not.toHaveBeenCalled();
    });

    test('native bridge cancellation rejects and does not launch BrowserDebugHost', async () => {
        let cancel: (() => void) | undefined;
        let managedConfiguration: vscode.DebugConfiguration | undefined;
        const cancellationToken = {
            isCancellationRequested: false,
            onCancellationRequested: (
                listener: () => void,
                _thisArgs?: unknown,
                _disposables?: vscode.Disposable[]
            ) => {
                cancel = listener;
                return { dispose: jest.fn() };
            },
        } as unknown as vscode.CancellationToken;
        jest.mocked(vscode.debug.startDebugging).mockImplementation(async (_folder, configuration) => {
            if (typeof configuration !== 'string') {
                managedConfiguration = configuration;
            }
            queueMicrotask(() => cancel?.());
            return true;
        });

        const provider = new BlazorDebugConfigurationProvider(logger, vscode);
        await expect(
            provider.resolveDebugConfiguration(
                undefined,
                {
                    name: 'Native cancellation',
                    type: 'blazorwasm',
                    request: 'attach',
                    projectPath: path.join(workspacePath, 'App.csproj'),
                    browser: 'edge',
                    nativeBrowserBridge: { adapterSupportsReadyEvent: true, browserPort: 6203 },
                    dotNetConfig: { program, coreClrMobileDebuggerOptions: { assetsPath } },
                },
                cancellationToken
            )
        ).rejects.toThrow('was canceled');
        publishNativeBridgeEvent('dotnet/lateEvent', {}, managedConfiguration!);
        expect(vscode.debug.stopDebugging).toHaveBeenCalledWith(expect.objectContaining({ id: 'native-session' }));
        expect(cp.spawn).not.toHaveBeenCalled();
    });

    test('native bridge opt-in is rejected for Mono without falling back', async () => {
        jest.mocked(BlazorDebugConfigurationProvider.isCoreClrRuntime).mockResolvedValue(false);
        const provider = new BlazorDebugConfigurationProvider(logger, vscode);
        await expect(
            provider.resolveDebugConfiguration(undefined, {
                name: 'Mono native bridge',
                type: 'blazorwasm',
                request: 'attach',
                projectPath: path.join(workspacePath, 'App.csproj'),
                nativeBrowserBridge: { adapterSupportsReadyEvent: true, browserPort: 6204 },
            })
        ).rejects.toThrow('supported only for CoreCLR');
        expect(cp.spawn).not.toHaveBeenCalled();
    });

    test.each([undefined, { enabled: true, readinessTimeout: 1 }])(
        'CoreCLR uses the compatible launch without waiting for adapter readiness (%j)',
        async (nativeBrowserBridge) => {
            const provider = new BlazorDebugConfigurationProvider(logger, vscode);
            jest.mocked(vscode.debug.startDebugging).mockImplementation(async () => new Promise(() => undefined));
            const browser = await provider.resolveDebugConfiguration(undefined, {
                name: 'Havit URL helper',
                type: 'blazorwasm',
                request: 'attach',
                projectPath: path.join(workspacePath, 'App.csproj'),
                cwd: workspacePath,
                browser: 'edge',
                url: 'http://127.0.0.1:8001/components/HxGrid',
                trace: true,
                nativeBrowserBridge,
                browserConfig: { runtimeExecutable: '/explicit/edge', targetId: 'legacy-target' },
                dotNetConfig: { debugServer: 4711, program, coreClrMobileDebuggerOptions: { assetsPath } },
            });
            const managed = jest.mocked(vscode.debug.startDebugging).mock.calls[0]?.[1] as vscode.DebugConfiguration;
            const resolved = await workspaceProvider.resolveDebugConfigurationWithSubstitutedVariables(folder, managed);
            const compatibilityBridge = resolved?.coreClrMobileDebuggerOptions.remoteBrowserBridge;
            expect(browser?.type).toBe('msedge');
            expect(browser?.trace).toBe(true);
            expect(browser?.runtimeExecutable).toBe('/explicit/edge');
            expect(browser?.port).toBe(6002);
            expect(browser?.inspectUri).toBe(
                `ws://127.0.0.1:${compatibilityBridge.relayPort}/ws-proxy?browser={browserInspectUri}`
            );
            expect(compatibilityBridge).toEqual({
                relayPort: expect.any(Number),
                browserPort: 6002,
                targetId: 'legacy-target',
            });
            expect(resolved?.debugServer).toBe(4711);
            expect(resolved?.coreClrMobileDebuggerOptions.token).toBeUndefined();
            expect(vscode.debug.onDidReceiveDebugSessionCustomEvent).not.toHaveBeenCalled();
            expect(cp.spawn).toHaveBeenCalledWith(
                expect.any(String),
                expect.arrayContaining(['--UseCoreClr', 'true']),
                expect.any(Object)
            );
        }
    );
    test('Mono managed debugger start failure is logged without preventing browser launch', async () => {
        const monoProject = fs.mkdtempSync(path.join(process.cwd(), 'out/mono-start-failure-'));
        const projectFile = path.join(monoProject, 'App.csproj');
        fs.writeFileSync(
            projectFile,
            '<Project><PropertyGroup><TargetFramework>net9.0</TargetFramework><UseMonoRuntime>true</UseMonoRuntime></PropertyGroup></Project>'
        );
        jest.mocked(vscode.workspace.getConfiguration).mockReturnValue({
            get: jest.fn(() => true),
        } as unknown as vscode.WorkspaceConfiguration);
        jest.mocked(BlazorDebugConfigurationProvider.isCoreClrRuntime).mockResolvedValue(false);
        jest.mocked(vscode.debug.startDebugging).mockResolvedValue(false);

        const provider = new BlazorDebugConfigurationProvider(logger, vscode);
        try {
            const browser = await provider.resolveDebugConfiguration(undefined, {
                name: 'Mono start failure',
                type: 'blazorwasm',
                request: 'attach',
                projectPath: projectFile,
                browser: 'edge',
                url: 'http://localhost:5000',
            });

            expect(browser?.type).toBe('msedge');
            expect(logger.error).toHaveBeenCalled();
        } finally {
            fs.rmSync(monoProject, { recursive: true });
        }
    });
    test('production mode ignores prototype dotnet and artifact environment overrides', async () => {
        const oldDotnet = process.env.VSCODE_CSHARP_WASMDBG_DOTNET;
        const oldArtifacts = process.env.VSCODE_CSHARP_WASMDBG_ARTIFACT_DIR;
        try {
            process.env.VSCODE_CSHARP_WASMDBG_DOTNET = __filename;
            process.env.VSCODE_CSHARP_WASMDBG_ARTIFACT_DIR = path.join(workspacePath, 'run', 'proxy-logs');
            await createBlazorManagedConfiguration({}, false);
            expect(vscode.commands.executeCommand).toHaveBeenCalledWith('dotnet.findPath', expect.any(Object));
            const [command, , options] = jest.mocked(cp.spawn).mock.calls[0];
            expect(command).not.toBe(__filename);
            expect(options).toMatchObject({ detached: true });
            expect((options as cp.SpawnOptions).env?.WASMDBG_ARTIFACT_DIR).not.toBe(
                process.env.VSCODE_CSHARP_WASMDBG_ARTIFACT_DIR
            );
        } finally {
            if (oldDotnet === undefined) {
                delete process.env.VSCODE_CSHARP_WASMDBG_DOTNET;
            } else {
                process.env.VSCODE_CSHARP_WASMDBG_DOTNET = oldDotnet;
            }
            if (oldArtifacts === undefined) {
                delete process.env.VSCODE_CSHARP_WASMDBG_ARTIFACT_DIR;
            } else {
                process.env.VSCODE_CSHARP_WASMDBG_ARTIFACT_DIR = oldArtifacts;
            }
        }
    });

    test('production mode ignores invalid prototype dotnet environment overrides', async () => {
        const old = process.env.VSCODE_CSHARP_WASMDBG_DOTNET;
        try {
            process.env.VSCODE_CSHARP_WASMDBG_DOTNET = 'relative-host';
            await expect(createBlazorManagedConfiguration({}, false)).resolves.toBeDefined();
            expect(vscode.commands.executeCommand).toHaveBeenCalledWith('dotnet.findPath', expect.any(Object));
        } finally {
            if (old === undefined) {
                delete process.env.VSCODE_CSHARP_WASMDBG_DOTNET;
            } else {
                process.env.VSCODE_CSHARP_WASMDBG_DOTNET = old;
            }
        }
    });
    test('Blazor preserves caller assets and options while enforcing browser connection defaults', async () => {
        const callerOptions = Object.freeze({
            assetsPath,
            ip: 'other-host',
            port: 1234,
            platform: 'android',
            isServer: false,
            customOption: 'retained',
        });
        const configuration = await createBlazorManagedConfiguration({
            program,
            coreClrMobileDebuggerOptions: callerOptions,
        });
        const resolved = await workspaceProvider.resolveDebugConfigurationWithSubstitutedVariables(
            folder,
            configuration
        );

        expect(resolved?.type).toBe('coreclr_wasm');
        expect(resolved?.program).toBe(program);
        expect(resolved?.debugServer).toBeUndefined();
        expect(resolved?.coreClrMobileDebuggerOptions).toEqual({
            ...callerOptions,
            ip: '127.0.0.1',
            port: 6002,
            platform: `browser;${process.arch}`,
            isServer: false,
            appUrl: 'http://localhost:5000',
            token: expect.any(String),
        });
        expect(workspaceProvider.getNet9WasmAssetsPathAndProgram).not.toHaveBeenCalled();
        expect(callerOptions.platform).toBe('android');
    });

    test('CoreCLR launch gives the remote the raw CDP port and uses its readiness inspect URI', async () => {
        jest.mocked(fs.existsSync).mockReturnValue(false);
        const provider = new BlazorDebugConfigurationProvider(logger, vscode);
        const browser = await provider.resolveDebugConfiguration(undefined, {
            name: 'Browser App',
            type: 'blazorwasm',
            request: 'attach',
            projectPath: path.join(workspacePath, 'App.csproj'),
            cwd: workspacePath,
            browser: 'chrome',
            url: 'http://localhost:5000',
            nativeBrowserBridge: { adapterSupportsReadyEvent: true, browserPort: 6200 },
            browserConfig: { targetId: 'page-1' },
        });
        const managedArg = jest.mocked(vscode.debug.startDebugging).mock.calls[0]?.[1];
        const managed = typeof managedArg === 'object' ? managedArg : undefined;

        expect(cp.spawn).not.toHaveBeenCalled();
        expect(managed?.coreClrMobileDebuggerOptions).toMatchObject({
            ip: '127.0.0.1',
            port: 6200,
            platform: `browser;${process.arch}`,
            isServer: false,
            appUrl: 'http://localhost:5000',
            targetId: 'page-1',
        });
        expect(managed?.coreClrMobileDebuggerOptions.remoteBrowserBridge).toBeUndefined();
        expect(browser?.inspectUri).toBe('ws://127.0.0.1:6300/{browserInspectUriPath}');
        expect(browser?.port).toBe(6200);
    });

    test('Blazor infers missing assets and program for the generated CoreCLR child', async () => {
        const configuration = await createBlazorManagedConfiguration();
        const resolved = await workspaceProvider.resolveDebugConfigurationWithSubstitutedVariables(
            folder,
            configuration
        );

        expect(resolved?.coreClrMobileDebuggerOptions).toEqual({
            ip: '127.0.0.1',
            port: 6002,
            platform: `browser;${process.arch}`,
            isServer: false,
            appUrl: 'http://localhost:5000',
            assetsPath: path.dirname(program),
            token: expect.any(String),
        });
        expect(resolved?.program).toBe(program);
        expect(workspaceProvider.getNet9WasmAssetsPathAndProgram).toHaveBeenCalledWith(folder);
    });

    test.each(['browser;x64', 'x64;browser', 'browser;arm64'])(
        'Direct CoreCLR configuration infers assets for platform %s',
        async (platform) => {
            const configuration: vscode.DebugConfiguration = {
                name: 'Direct CoreCLR',
                type: 'coreclr_wasm',
                request: 'launch',
                coreClrMobileDebuggerOptions: {
                    ip: '127.0.0.1',
                    port: 6200,
                    platform,
                    isServer: false,
                    appUrl: 'http://localhost:5000',
                },
            };
            const resolved = await workspaceProvider.resolveDebugConfigurationWithSubstitutedVariables(
                folder,
                configuration
            );

            expect(resolved?.coreClrMobileDebuggerOptions).toEqual({
                ip: '127.0.0.1',
                port: 6200,
                platform: `browser;${platform.includes('arm64') ? 'arm64' : 'x64'}`,
                isServer: false,
                appUrl: 'http://localhost:5000',
                assetsPath: path.dirname(program),
            });
            expect(resolved?.program).toBe(program);
            expect(resolved?.debugServer).toBeUndefined();
        }
    );

    test.each([undefined, 0, 65536, 1.5, '6100'])(
        'Direct CoreCLR browser configuration rejects invalid DevTools port %s',
        async (port) => {
            const configuration: vscode.DebugConfiguration = {
                name: 'Direct CoreCLR',
                type: 'coreclr_wasm',
                request: 'launch',
                coreClrMobileDebuggerOptions: {
                    ip: '127.0.0.1',
                    port,
                    platform: 'browser;x64',
                    isServer: false,
                    appUrl: 'http://localhost:5000',
                },
            };

            await expect(
                workspaceProvider.resolveDebugConfigurationWithSubstitutedVariables(folder, configuration)
            ).rejects.toThrow('coreClrMobileDebuggerOptions.port');
        }
    );

    test('Direct CoreCLR configuration preserves explicit host assets and program', async () => {
        const configuration: vscode.DebugConfiguration = {
            name: 'Direct CoreCLR',
            type: 'coreclr_wasm',
            request: 'launch',
            program,
            coreClrMobileDebuggerOptions: {
                ip: '127.0.0.1',
                port: 6200,
                platform: 'browser;x64',
                isServer: false,
                appUrl: 'http://localhost:5000',
                assetsPath,
            },
        };
        const resolved = await workspaceProvider.resolveDebugConfigurationWithSubstitutedVariables(
            folder,
            configuration
        );

        expect(resolved?.coreClrMobileDebuggerOptions.assetsPath).toBe(assetsPath);
        expect(resolved?.program).toBe(program);
        expect(workspaceProvider.getNet9WasmAssetsPathAndProgram).not.toHaveBeenCalled();
    });

    test.each(['android;x64', 'notbrowser;x64', '', undefined])(
        'Direct CoreCLR browser configuration rejects unsupported platform %s',
        async (platform) => {
            const configuration: vscode.DebugConfiguration = {
                name: 'Other platform',
                type: 'coreclr_wasm',
                request: 'launch',
                coreClrMobileDebuggerOptions: {
                    ip: '127.0.0.1',
                    port: 6200,
                    platform,
                    isServer: false,
                    appUrl: 'http://localhost:5000',
                },
            };
            await expect(
                workspaceProvider.resolveDebugConfigurationWithSubstitutedVariables(folder, configuration)
            ).rejects.toThrow('coreClrMobileDebuggerOptions.platform');
            expect(workspaceProvider.getNet9WasmAssetsPathAndProgram).not.toHaveBeenCalled();
        }
    );

    test.each(['browser', 'browser;x64'])(
        'Mono configuration for a CoreCLR project fails with migration guidance (%s)',
        async (platform) => {
            const configuration: vscode.DebugConfiguration = {
                name: 'Converted CoreCLR',
                type: 'monovsdbg_wasm',
                request: 'launch',
                program,
                monoDebuggerOptions: { platform, assetsPath, port: 6200, isServer: true },
            };
            await expect(
                workspaceProvider.resolveDebugConfigurationWithSubstitutedVariables(folder, configuration)
            ).rejects.toThrow('Use a coreclr_wasm configuration');
        }
    );

    test('Mono browser configuration remains Mono when the project does not select CoreCLR', async () => {
        jest.mocked(BlazorDebugConfigurationProvider.isCoreClrRuntime).mockResolvedValue(false);
        const configuration: vscode.DebugConfiguration = {
            name: 'Mono browser',
            type: 'monovsdbg_wasm',
            request: 'launch',
            monoDebuggerOptions: { platform: 'browser' },
        };
        const resolved = await workspaceProvider.resolveDebugConfigurationWithSubstitutedVariables(
            folder,
            configuration
        );

        expect(resolved?.type).toBe('monovsdbg_wasm');
        expect(resolved?.coreClrMobileDebuggerOptions).toBeUndefined();
        expect(resolved?.monoDebuggerOptions).toEqual({ platform: 'browser', assetsPath: path.dirname(program) });
        expect(resolved?.program).toBe(program);
        expect(resolved?.debugServer).toBeUndefined();
    });
});
