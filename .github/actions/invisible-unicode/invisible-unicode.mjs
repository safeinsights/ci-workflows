// OTTER-1049 (RISK-139): Trojan Source (CVE-2021-42574) and hidden-instruction characters, in every tracked file.
// Names need no control character. U+2800 (Braille blank) has no invisible property but renders as a space.
const INVISIBLE_IN_NAME = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/gu
// TAB, LF and a CRLF line ending are the only controls a text file needs. A lone CR hides the text before it in a
// terminal, also at the end of a file with no final LF, where the shell prompt draws over the last line.
const INVISIBLE = new RegExp(`(?![\\t\\n]|\\r\\n)${INVISIBLE_IN_NAME.source}`, 'gu')

const toCodePoint = (char) => `U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`

export function findInvisibleCharacters(text) {
    // Each line keeps its LF, so a CR is exempt only when an LF follows it.
    return text.split(/(?<=\n)/).flatMap((line, index) => {
        // Counts code points from the previous finding only, so a line full of findings stays linear.
        let column = 1
        let counted = 0
        return Array.from(line.matchAll(INVISIBLE), (match) => {
            column += Array.from(line.slice(counted, match.index)).length
            counted = match.index
            return { line: index + 1, column, codePoint: toCodePoint(match[0]) }
        })
    })
}

export function findInvisibleInName(name) {
    return Array.from(name.matchAll(INVISIBLE_IN_NAME), (match) => toCodePoint(match[0]))
}
