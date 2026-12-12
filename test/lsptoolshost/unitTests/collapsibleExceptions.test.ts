/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, test, expect } from '@jest/globals';
import { collapseExceptions } from '../../../src/lsptoolshost/hover/collapsibleExceptions';

// The exceptions section as the server sends it.
const hover =
    'Copies a file\\.  \r\n  \r\n' +
    '‌Exceptions:  \r\n' +
    '&nbsp;&nbsp;System\\.ArgumentNullException: value is null\\.  \r\n' +
    '&nbsp;&nbsp;System\\.IO\\.IOException: An I/O error has occurred\\.‌  \r\n';

describe('collapseExceptions', () => {
    test('shows only the toggle when collapsed', () => {
        expect(collapseExceptions(hover, false)).toBe(
            'Copies a file\\.  \r\n  \r\n[$(chevron-right) Exceptions](command:csharp.toggleHoverExceptions)  \r\n'
        );
    });

    test('shows the toggle and the exceptions when expanded', () => {
        expect(collapseExceptions(hover, true)).toBe(
            'Copies a file\\.  \r\n  \r\n' +
                '[$(chevron-down) Exceptions](command:csharp.toggleHoverExceptions)  \r\n' +
                '&nbsp;&nbsp;System\\.ArgumentNullException: value is null\\.  \r\n' +
                '&nbsp;&nbsp;System\\.IO\\.IOException: An I/O error has occurred\\.  \r\n'
        );
    });

    test('leaves markdown without the marked section alone', () => {
        expect(collapseExceptions('Copies a file.\n', false)).toBeUndefined();
    });
});
