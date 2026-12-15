/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, jest, test } from '@jest/globals';
import * as vscode from 'vscode';
import { BuildDiagnosticsService } from '../../../src/lsptoolshost/diagnostics/buildDiagnosticsService';

// Use VS Code's real URI implementation, which canonicalizes Windows drive letters to lowercase.
jest.mock('vscode', () => ({
    Uri: jest.requireActual<typeof import('vscode-uri')>('vscode-uri').URI,
    workspace: { textDocuments: [] },
}));

jest.mock('../../../src/shared/options', () => ({
    languageServerOptions: { analyzerDiagnosticScope: 'openFiles', compilerDiagnosticScope: 'openFiles' },
}));

describe('BuildDiagnosticsService', () => {
    test('hides compiler diagnostics reported by build when a file is opened after the build', async () => {
        const displayed = new Map<string, readonly vscode.Diagnostic[]>();
        const collection = {
            set: (
                uriOrEntries: vscode.Uri | [vscode.Uri, vscode.Diagnostic[]][],
                diagnostics?: vscode.Diagnostic[]
            ) => {
                const entries = Array.isArray(uriOrEntries) ? uriOrEntries : [[uriOrEntries, diagnostics!] as const];
                entries.forEach(([uri, d]) => displayed.set(uri.toString(), d));
            },
        } as unknown as vscode.DiagnosticCollection;
        const service = new BuildDiagnosticsService(collection);
        const diagnostic = { code: 'CS1513', message: '} expected' } as vscode.Diagnostic;

        // C# Dev Kit reports the path as written by MSBuild, with an uppercase drive letter.
        await service.setBuildDiagnostics({ 'C:\\src\\Program.cs': [diagnostic] }, []);

        const document = { uri: vscode.Uri.file('c:\\src\\Program.cs'), isClosed: false } as vscode.TextDocument;
        await service._onFileOpened(document, []);

        expect(displayed.get(document.uri.toString())).toEqual([]);
    });
});
