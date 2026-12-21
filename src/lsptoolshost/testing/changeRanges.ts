/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export function changeRanges(rows: Iterable<{ type: string; newLine: number | null }>) {
    const ranges: { first: number; last: number }[] = [];
    for (const row of rows) {
        if (row.type !== 'added' || row.newLine === null) {
            continue;
        }
        const line = row.newLine - 1;
        const previous = ranges[ranges.length - 1];
        if (previous && previous.last + 1 === line) {
            previous.last = line;
        } else {
            ranges.push({ first: line, last: line });
        }
    }
    return ranges;
}
