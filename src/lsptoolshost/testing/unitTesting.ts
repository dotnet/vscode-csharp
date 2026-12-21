/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as languageClient from 'vscode-languageclient';
import { RoslynLanguageServer } from '../server/roslynLanguageServer';
import { RunTestsParams, RunTestsPartialResult, RunTestsRequest, TestProgress } from '../server/roslynProtocol';
import { changeRanges } from './changeRanges';
import { getRunSettings } from './runSettings';
import { UriConverter } from '../utils/uriConverter';
import { showErrorMessage } from '../../shared/observers/utils/showMessage';
import { getCSharpDevKit } from '../../utils/getCSharpDevKit';

export function registerUnitTestingCommands(context: vscode.ExtensionContext, languageServer: RoslynLanguageServer) {
    if (getCSharpDevKit()) {
        // If using C# devkit, we don't need to register any test commands.
        return;
    }
    const dotnetTestChannel = vscode.window.createOutputChannel(vscode.l10n.t('.NET Test Log'));
    context.subscriptions.push(
        vscode.commands.registerCommand('dotnet.test.run', async (request): Promise<TestProgress | undefined> =>
            runTests(request, languageServer, dotnetTestChannel)
        )
    );
    context.subscriptions.push(
        // We don't use registerTextEditorCommand because it is required to run synchronously and is not awaitable.
        // See https://github.com/microsoft/vscode/issues/16814 for more info.
        vscode.commands.registerCommand(
            'dotnet.test.runTestsInContext',
            async (options?: { pickChange?: boolean }): Promise<TestProgress | undefined> =>
                runTestsInContext(false, languageServer, dotnetTestChannel, options?.pickChange === true)
        )
    );

    context.subscriptions.push(
        vscode.commands.registerCommand(
            'dotnet.test.debugTestsInContext',
            async (): Promise<TestProgress | undefined> => runTestsInContext(true, languageServer, dotnetTestChannel)
        )
    );
}

async function runTestsInContext(
    debug: boolean,
    languageServer: RoslynLanguageServer,
    dotnetTestChannel: vscode.OutputChannel,
    pickChange = false
): Promise<TestProgress | undefined> {
    const activeEditor = vscode.window.activeTextEditor;
    if (!activeEditor) {
        throw new Error('No active editor');
    }
    let contextRange: languageClient.Range = {
        start: activeEditor.selection.active,
        end: activeEditor.selection.active,
    };
    if (pickChange) {
        const { document } = activeEditor;
        const { uri, version } = document;
        if (uri.scheme !== 'file' || document.isDirty || !vscode.workspace.isTrusted) {
            return;
        }
        interface GitExtension {
            getAPI(version: 1): {
                getRepository(uri: vscode.Uri): { diffWithHEAD(path: string): Promise<string> } | null;
            };
        }
        const git = await vscode.extensions.getExtension<GitExtension>('vscode.git')?.activate();
        const repository = git?.getAPI(1).getRepository(uri);
        if (!repository) {
            void vscode.window.showInformationMessage(vscode.l10n.t('Open a C# file in a Git repository.'));
            return;
        }
        const { patchCoordinates } = await import('@mattbusel/throng-review/coordinates');
        const ranges = changeRanges(patchCoordinates(await repository.diffWithHEAD(uri.fsPath)));
        if (document.version !== version || activeEditor !== vscode.window.activeTextEditor) {
            return;
        }
        const items = ranges
            .filter(({ last }) => last < document.lineCount)
            .map(({ first, last }) => ({
                label: vscode.l10n.t('Lines {0} to {1}', first + 1, last + 1),
                description: document.lineAt(first).text.trim(),
                range: { start: document.lineAt(first).range.start, end: document.lineAt(last).range.end },
            }));
        if (!items.length) {
            void vscode.window.showInformationMessage(vscode.l10n.t('No added or modified lines since HEAD.'));
            return;
        }
        const change = await vscode.window.showQuickPick(items, {
            placeHolder: vscode.l10n.t('Run tests in the selected changed range'),
        });
        if (!change || document.version !== version || activeEditor !== vscode.window.activeTextEditor) {
            return;
        }
        contextRange = change.range;
    }
    const textDocument: languageClient.TextDocumentIdentifier = languageClient.TextDocumentIdentifier.create(
        UriConverter.serialize(activeEditor.document.uri)
    );
    const request: RunTestsParams = { textDocument: textDocument, range: contextRange, attachDebugger: debug };
    return runTests(request, languageServer, dotnetTestChannel);
}

let _testRunInProgress = false;

async function runTests(
    request: RunTestsParams,
    languageServer: RoslynLanguageServer,
    dotnetTestChannel: vscode.OutputChannel
): Promise<TestProgress | undefined> {
    if (_testRunInProgress) {
        showErrorMessage(vscode, vscode.l10n.t('Test run already in progress'));
        return;
    }

    request.runSettingsPath = getRunSettings(request.textDocument.uri, dotnetTestChannel);

    _testRunInProgress = true;

    dotnetTestChannel.show(true);
    let lastProgress: TestProgress | undefined = undefined;
    await vscode.window
        .withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: 'Dotnet Test',
                cancellable: true,
            },
            async (progress, token) => {
                let totalReportedComplete = 0;
                const writeOutput = (output: RunTestsPartialResult) => {
                    if (output.message) {
                        dotnetTestChannel.appendLine(output.message);
                    }

                    if (output.progress) {
                        const totalTests = output.progress.totalTests;
                        const completed =
                            output.progress.testsPassed + output.progress.testsFailed + output.progress.testsSkipped;

                        // VSCode requires us to report the additional amount completed (in x out of 100) from this report compared to what we've previously reported.
                        const reportIncrement = ((completed - totalReportedComplete) / totalTests) * 100;
                        progress.report({ message: output.stage, increment: reportIncrement });
                        totalReportedComplete = completed;
                        lastProgress = output.progress;
                    } else {
                        progress.report({ message: output.stage });
                    }
                };

                progress.report({ message: 'Saving files...' });
                // Ensure all files are saved before we run tests so they accurately reflect what the user has requested to run.
                await vscode.workspace.saveAll(/*includeUntitled*/ false);

                progress.report({ message: 'Requesting server...' });
                const responsePromise = languageServer.sendRequestWithProgress(
                    RunTestsRequest.type,
                    request,
                    async (p) => {
                        writeOutput(p);
                    },
                    token
                );

                await responsePromise.then(
                    (result) => {
                        result.forEach((r) => {
                            writeOutput(r);
                        });
                        return;
                    },
                    (err) => {
                        dotnetTestChannel.appendLine(err);
                        return;
                    }
                );
            }
        )
        .then(
            () => {
                _testRunInProgress = false;
            },
            () => {
                _testRunInProgress = false;
            }
        );

    return lastProgress;
}
