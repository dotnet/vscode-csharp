/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { ProvideCodeActionsSignature } from 'vscode-languageclient';
import { filterCodeActions, provideCodeActions } from '../../../src/lsptoolshost/codeActions/codeActionMiddleware';
import { getWorkspaceConfiguration } from '../../fakes';

const actions = [
    { title: 'Extract base class...' },
    { title: 'Extract method' },
    { title: 'Extract local function' },
    { title: 'Generate constructor' },
];

// The filter only reads `title`, so plain objects stand in for vscode.CodeAction / vscode.Command.
const filter = (patterns: string[] | null | undefined) =>
    filterCodeActions(actions as never[], patterns)?.map((action: { title: string }) => action.title);

describe('filterCodeActions', () => {
    test('keeps everything without patterns', () => {
        expect(filter([])).toHaveLength(4);
        expect(filter(undefined)).toHaveLength(4);
        expect(filter(null)).toHaveLength(4);
    });

    test('removes the actions whose title matches a pattern', () => {
        expect(filter(['^Extract (base class|method)'])).toEqual(['Extract local function', 'Generate constructor']);
    });

    test('matches case-insensitively and with several patterns', () => {
        expect(filter(['extract local', 'CONSTRUCTOR$'])).toEqual(['Extract base class...', 'Extract method']);
    });

    test('ignores an invalid pattern and applies the others', () => {
        expect(filter(['(', '^Extract method'])).toEqual([
            'Extract base class...',
            'Extract local function',
            'Generate constructor',
        ]);
    });

    test('passes null and undefined results through', () => {
        expect(filterCodeActions(null, ['x'])).toBeNull();
        expect(filterCodeActions(undefined, ['x'])).toBeUndefined();
    });
});

describe('provideCodeActions middleware', () => {
    beforeEach(() => {
        jest.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue(getWorkspaceConfiguration());
    });

    const next = (async () => actions as never[]) as ProvideCodeActionsSignature;
    const run = async () =>
        (
            (await provideCodeActions(
                undefined as never,
                undefined as never,
                undefined as never,
                undefined as never,
                next
            )) ?? []
        ).map((action) => action.title);

    test('returns the server result unchanged by default', async () => {
        expect(await run()).toHaveLength(4);
    });

    test('applies "dotnet.codeActions.exclude"', async () => {
        await vscode.workspace.getConfiguration().update('dotnet.codeActions.exclude', ['^Extract']);

        expect(await run()).toEqual(['Generate constructor']);
    });
});
