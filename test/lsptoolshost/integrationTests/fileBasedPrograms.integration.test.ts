/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';
import testAssetWorkspace from './testAssets/testAssetWorkspace';
import {
    activateCSharpExtension,
    closeAllEditorsAsync,
    getCompletionsAsync,
    openFileInWorkspaceAsync,
    revertActiveFile,
    restartLanguageServer,
    waitForAllAsyncOperationsAsync,
    waitForExpectedResult,
    describeIfFileBasedPrograms,
} from './integrationHelpers';
import { beforeAll, beforeEach, afterAll, test, expect, afterEach } from '@jest/globals';
import { CSharpExtensionExports } from '../../../src/csharpExtensionExports';

describeIfFileBasedPrograms(`File-based Programs Tests`, () => {
    let exports: CSharpExtensionExports;

    beforeAll(async () => {
        exports = await activateCSharpExtension();
    });

    beforeEach(async () => {
        await openFileInWorkspaceAsync(path.join('src', 'scripts', 'app1.cs'));
    });

    afterEach(async () => {
        await revertActiveFile();
        await closeAllEditorsAsync();
    });

    afterAll(async () => {
        await testAssetWorkspace.cleanupWorkspace();
        // The tests load file-based programs. Restart so that later suites see only the default solution.
        await restartLanguageServer();
    });

    test('Inserting package directive triggers a restore', async () => {
        await vscode.window.activeTextEditor!.edit((editBuilder) => {
            editBuilder.insert(new vscode.Position(0, 0), '#:package Newtonsoft.Json@13.0.3');
            editBuilder.insert(new vscode.Position(1, 0), 'using Newton');
        });

        // Note: FBP project system doesn't register file watchers until first design-time build completes.
        await waitForAllAsyncOperationsAsync(exports);

        // Save the document, triggering a new design-time build, then wait for it.
        await vscode.window.activeTextEditor!.document.save();
        await waitForAllAsyncOperationsAsync(exports);

        const position = new vscode.Position(1, 'using Newton'.length);
        await waitForExpectedResult<vscode.CompletionList>(
            async () => getCompletionsAsync(position, undefined, 10),
            10 * 1000,
            100,
            (completionItems) => expect(completionItems.items.map((item) => item.label)).toContain('Newtonsoft')
        );
    });
});
