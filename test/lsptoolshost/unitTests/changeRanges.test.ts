/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, test } from '@jest/globals';
import { changeRanges } from '../../../src/lsptoolshost/testing/changeRanges';

describe('Run Tests in Context ranges', () => {
    test('uses zero-based contiguous ranges and skips removed lines and context', () => {
        expect(
            changeRanges([
                { type: 'removed', newLine: null },
                { type: 'added', newLine: 1 },
                { type: 'added', newLine: 2 },
                { type: 'context', newLine: 3 },
                { type: 'added', newLine: 9 },
            ])
        ).toEqual([
            { first: 0, last: 1 },
            { first: 8, last: 8 },
        ]);
        expect(changeRanges([{ type: 'removed', newLine: null }])).toEqual([]);
    });
});
