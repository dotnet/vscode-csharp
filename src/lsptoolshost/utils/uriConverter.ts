/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

export class UriConverter {
    public static serialize(uri: vscode.Uri): string {
        return uri.toString(true);
    }

    public static deserialize(value: string): vscode.Uri {
        // Some diagnostic help links are emitted without a URI scheme (e.g. the
        // codeDescription.href for SYSLIB1230/SYSLIB1092 is `aka.ms/GeneratedComInterfaceUsage`).
        // vscode.Uri.parse with strict=true throws "Scheme is missing" for those, which fails
        // the conversion of the whole workspace diagnostics result. Treat a scheme-less
        // host-style value as an https link so the diagnostic and its help link survive.
        if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) && /^[^/]+\.[^/]+(\/|$)/.test(value)) {
            return vscode.Uri.parse(`https://${value}`, true);
        }

        return vscode.Uri.parse(value, true);
    }
}
