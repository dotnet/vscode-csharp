/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as vscode from 'vscode';
import { expect } from '@jest/globals';
import { restartLanguageServer, waitForExpectedResult, waitForServerOperationsAsync } from './integrationHelpers';
import { CSharpExtensionExports } from '../../../src/csharpExtensionExports';

function sortDiagnostics(diagnostics: vscode.Diagnostic[]): vscode.Diagnostic[] {
    return diagnostics.sort((a, b) => {
        const rangeCompare = a.range.start.compareTo(b.range.start);
        if (rangeCompare !== 0) {
            return rangeCompare;
        }

        return getCode(a).localeCompare(getCode(b));
    });
}

export async function waitForExpectedDiagnostics(
    assertExpectedDiagnostics: (input: [vscode.Uri, vscode.Diagnostic[]][]) => void,
    file?: vscode.Uri
): Promise<void> {
    const duration = 30 * 1000;
    const step = 500;
    await waitForExpectedResult<[vscode.Uri, vscode.Diagnostic[]][]>(
        () => {
            const diagnostics: [vscode.Uri, vscode.Diagnostic[]][] = [];
            if (file) {
                diagnostics.push([file, sortDiagnostics(vscode.languages.getDiagnostics(file))]);
            } else {
                const allDiagnostics = vscode.languages.getDiagnostics();
                for (const [uri, uriDiagnostics] of allDiagnostics) {
                    diagnostics.push([uri, sortDiagnostics(uriDiagnostics)]);
                }
            }

            return diagnostics;
        },
        duration,
        step,
        assertExpectedDiagnostics
    );
}

export const diagnosticSettingNames = [
    'dotnet.backgroundAnalysis.compilerDiagnosticsScope',
    'dotnet.backgroundAnalysis.analyzerDiagnosticsScope',
    'dotnet.diagnostics.reportInformationAsHint',
];

export async function setDiagnosticSettings(options: {
    compilerScope: string;
    analyzerScope: string;
    reportInformationAsHint: boolean;
}): Promise<void> {
    const dotnetConfig = vscode.workspace.getConfiguration('dotnet');
    const hintChanged =
        dotnetConfig.get<boolean>('diagnostics.reportInformationAsHint') !== options.reportInformationAsHint;
    await dotnetConfig.update('backgroundAnalysis.compilerDiagnosticsScope', options.compilerScope);
    await dotnetConfig.update('backgroundAnalysis.analyzerDiagnosticsScope', options.analyzerScope);
    await dotnetConfig.update('diagnostics.reportInformationAsHint', options.reportInformationAsHint);

    if (hintChanged) {
        // The client maps Information to Hint only when the server returns a full report.
        // This setting does not affect the server, so the server sends no refresh, and existing results keep the old mapping.
        await restartLanguageServer();
        return;
    }

    // A scope change makes the server ask the client to refresh diagnostics.
    // 'LanguageServer' waits for the server to apply the configuration change.
    // 'DiagnosticService' waits until the client has acknowledged the refresh request.
    const exports = vscode.extensions.getExtension<CSharpExtensionExports>('ms-dotnettools.csharp')!.exports;
    await waitForServerOperationsAsync(exports, ['LanguageServer', 'DiagnosticService']);
}

export function getCode(diagnostic: vscode.Diagnostic): string {
    const code: {
        value: string | number;
        target: vscode.Uri;
    } = diagnostic.code as any;
    expect(code).toBeDefined();
    return code.value.toString();
}
