/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import * as vscode from 'vscode';
import { describe, beforeAll, afterAll, test, expect, beforeEach, afterEach } from '@jest/globals';
import testAssetWorkspace from './testAssets/testAssetWorkspace';
import * as integrationHelpers from './integrationHelpers';
import { InlayHint, InlayHintKind, Position } from 'vscode-languageclient';

describe(`Inlay Hints Tests`, () => {
    const enabledSettings = [
        'editor.inlayHints.enabled',
        'dotnet.inlayHints.enableInlayHintsForParameters',
        'dotnet.inlayHints.enableInlayHintsForLiteralParameters',
        'dotnet.inlayHints.enableInlayHintsForObjectCreationParameters',
        'dotnet.inlayHints.enableInlayHintsForIndexerParameters',
        'dotnet.inlayHints.enableInlayHintsForOtherParameters',
        'dotnet.inlayHints.suppressInlayHintsForParametersThatDifferOnlyBySuffix',
        'dotnet.inlayHints.suppressInlayHintsForParametersThatMatchMethodIntent',
        'dotnet.inlayHints.suppressInlayHintsForParametersThatMatchArgumentName',
        'csharp.inlayHints.enableInlayHintsForTypes',
        'csharp.inlayHints.enableInlayHintsForImplicitVariableTypes',
        'csharp.inlayHints.enableInlayHintsForLambdaParameterTypes',
        'csharp.inlayHints.enableInlayHintsForImplicitObjectCreation',
    ];

    beforeAll(async () => {
        const config = vscode.workspace.getConfiguration();
        for (const setting of enabledSettings) {
            await config.update(setting, true);
        }

        // Activation waits for the server to process the setting changes.
        await integrationHelpers.activateCSharpExtension();
    });

    beforeEach(async () => {
        await integrationHelpers.openFileInWorkspaceAsync(path.join('src', 'app', 'inlayHints.cs'));
    });

    afterAll(async () => {
        await integrationHelpers.restoreWorkspaceSettingsAsync(enabledSettings);
        await testAssetWorkspace.cleanupWorkspace();
    });

    afterEach(async () => {
        await integrationHelpers.closeAllEditorsAsync();
    });

    test('Hints retrieved for region', async () => {
        const range = new vscode.Range(new vscode.Position(4, 8), new vscode.Position(15, 85));
        const activeDocument = vscode.window.activeTextEditor?.document.uri;
        if (!activeDocument) {
            throw new Error('No active document');
        }
        const hints: vscode.InlayHint[] = await vscode.commands.executeCommand(
            'vscode.executeInlayHintProvider',
            activeDocument,
            range
        );

        expect(hints).toHaveLength(6);

        assertInlayHintEqual(hints[0], InlayHint.create(Position.create(6, 12), 'InlayHints', InlayHintKind.Type));
        assertInlayHintEqual(hints[1], InlayHint.create(Position.create(7, 27), 'InlayHints', InlayHintKind.Type));
        assertInlayHintEqual(hints[2], InlayHint.create(Position.create(8, 28), 'string', InlayHintKind.Type));
        assertInlayHintEqual(hints[3], InlayHint.create(Position.create(9, 17), 'i:', InlayHintKind.Parameter));
        assertInlayHintEqual(hints[4], InlayHint.create(Position.create(10, 15), 'param1:', InlayHintKind.Parameter));
        assertInlayHintEqual(hints[5], InlayHint.create(Position.create(11, 27), 'param1:', InlayHintKind.Parameter));

        function assertInlayHintEqual(actual: vscode.InlayHint, expected: InlayHint) {
            const actualLabel = actual.label as string;
            expect(actualLabel).toBe(expected.label);
            expect(actual.position.line).toBe(expected.position.line);
            expect(actual.position.character).toBe(expected.position.character);
            expect(actual.kind).toBe(expected.kind);
        }
    });
});
