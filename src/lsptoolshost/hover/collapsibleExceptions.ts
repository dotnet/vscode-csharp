/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

// The server wraps the exceptions section of the hover in this character when the client advertises
// _roslyn_supportsCollapsibleExceptions.
const exceptionsMarker = '‌';
const toggleExceptionsCommand = 'csharp.toggleHoverExceptions';
const exceptionsExpandedKey = 'csharp.hoverExceptionsExpanded';

/**
 * Replaces the marked exceptions section with a link that toggles it, followed by the exceptions when expanded.
 * Returns undefined when the markdown has no marked section.
 */
export function collapseExceptions(markdown: string, expanded: boolean): string | undefined {
    const start = markdown.indexOf(exceptionsMarker);
    const end = markdown.lastIndexOf(exceptionsMarker);
    if (start < 0 || end <= start) {
        return undefined;
    }

    // The first line of the section is its localized "Exceptions:" header.
    const section = markdown.slice(start + 1, end);
    const headerEnd = section.indexOf('\n');
    const headerLine = headerEnd < 0 ? section : section.slice(0, headerEnd);
    const header = headerLine.trim();
    // Keep the rest of the header line (the markdown line break) and the items that follow it.
    const items = headerLine.slice(headerLine.indexOf(header) + header.length) + section.slice(headerLine.length);
    const icon = expanded ? '$(chevron-down)' : '$(chevron-right)';
    const toggle = `[${icon} ${header.replace(/:$/, '')}](command:${toggleExceptionsCommand})`;

    return markdown.slice(0, start) + toggle + (expanded ? items : '') + markdown.slice(end + 1);
}

export class CollapsibleExceptions {
    private _lastHover: { uri: vscode.Uri; position: vscode.Position } | undefined;

    constructor(private readonly _context: vscode.ExtensionContext) {
        _context.subscriptions.push(
            vscode.commands.registerCommand(toggleExceptionsCommand, async () => this.toggleExceptions())
        );
    }

    public apply(
        hover: vscode.Hover | null | undefined,
        document: vscode.TextDocument,
        position: vscode.Position
    ): vscode.Hover | null | undefined {
        if (!hover) {
            return hover;
        }

        this._lastHover = { uri: document.uri, position };
        const expanded = this._context.globalState.get<boolean>(exceptionsExpandedKey, false);
        hover.contents = hover.contents.map((content) =>
            content instanceof vscode.MarkdownString ? this.rewrite(content, expanded) : content
        );
        return hover;
    }

    private rewrite(markdown: vscode.MarkdownString, expanded: boolean): vscode.MarkdownString {
        const value = collapseExceptions(markdown.value, expanded);
        if (value === undefined) {
            return markdown;
        }

        const result = new vscode.MarkdownString(value, true);
        result.isTrusted = { enabledCommands: [toggleExceptionsCommand] };
        result.supportHtml = markdown.supportHtml;
        result.baseUri = markdown.baseUri;
        return result;
    }

    private async toggleExceptions(): Promise<void> {
        const expanded = this._context.globalState.get<boolean>(exceptionsExpandedKey, false);
        await this._context.globalState.update(exceptionsExpandedKey, !expanded);

        // Show the hover again where it was, so the change is visible straight away. The show hover command
        // opens at the cursor and only focuses a hover that is already visible, so move the cursor to the
        // hovered position and hide the current hover first.
        const editor = vscode.window.activeTextEditor;
        if (this._lastHover && editor?.document.uri.toString() === this._lastHover.uri.toString()) {
            editor.selection = new vscode.Selection(this._lastHover.position, this._lastHover.position);
            await vscode.commands.executeCommand('editor.action.hideHover');
            await vscode.commands.executeCommand('editor.action.showHover');
        }
    }
}
