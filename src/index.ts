// ── External Dependencies & Registrations
import { type InfoField, type Options, parse, type Parser } from 'csv-parse/browser/esm';
export type { Options, Parser } from 'csv-parse/browser/esm';

// ── DPUse Framework
import { DEFAULT_DELIMITED_TEXT_READING_CONFIG } from '@dpuse/dpuse-shared';
import { loadReaderShared } from '@dpuse/dpuse-shared';
import type {
    AuditStreamOptions,
    DelimitedTextReadingConfig,
    ParsedRecord,
    ParsedRecordsChunk,
    ParsePreviewOptions,
    ParsePreviewResult,
    ParserInterface,
    ParseStreamOptions,
    ParseStreamSummary,
    SampleIssue,
    StreamAudit,
    ToolConfig,
    ValueDelimiterId
} from '@dpuse/dpuse-shared';
import { constructIssueCollector, constructTextDecoder, countReplacementCharacters } from '@dpuse/dpuse-shared';
import { listValueDelimiterCharacters, parseDelimitedPreview } from '@dpuse/dpuse-shared';

// ── Types ────────────────────────────────────────────────────────────────────────────────────────────────────────────

type ParseError = Error & { code?: string; field?: unknown; index?: number; lines?: number; records?: number }; // The context csv-parse adds to an error.

// What the parser has produced and not yet handed over. Its events add to it as it parses.
interface ParserOutput {
    error: Error | undefined;
    records: ParsedRecord[];
}

// ── Constants ────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Baseline parser configuration pinned to explicit values to prevent behavioural drift across parser upgrades.
 * Intentionally exhaustive, even where values mirror current defaults. See: https://csv.js.org/parse/options/ for more information.
 *
 * The settings the user can choose are set here to their defaults, and 'constructReadingOptions' replaces them.
 *
 * `cast`, `objname`, `on_record`, `on_skip`, and `to` are intentionally omitted rather than set to `undefined`:
 * their csv-parse types don't include `undefined` in the property's own type (only via the optional `?`), which
 * `exactOptionalPropertyTypes` rejects as an explicit assignment. Omitting the key is equivalent at runtime — csv-parse
 * treats "absent" and "explicitly undefined" identically — so this preserves the "pin every default explicitly"
 * intent without a type error. (`to`'s documented default of 1 also can't be used regardless: it triggers
 * `TypeError: "listener" argument must be a function`.)
 */
const DEFAULT_OPTIONS: Options = {
    bom: false,
    cast_date: false,
    columns: false,
    comment: '',
    comment_no_infix: false,
    delimiter: ',',
    encoding: 'utf-8',
    escape: '"',
    from: 1,
    from_line: 1,
    group_columns_by_name: false,
    ignore_last_delimiters: false,
    info: false,
    ltrim: false,
    max_record_size: 0,
    quote: '"',
    raw: false,
    record_delimiter: [],
    relax_column_count: false,
    relax_column_count_less: false,
    relax_column_count_more: false,
    relax_quotes: false,
    rtrim: false,
    skip_empty_lines: false,
    skip_records_with_empty_values: false,
    skip_records_with_error: false,
    to_line: -1,
    trim: false
};

// WebKit hands over a file stream in pieces of about 18 MB, against about 2 MB in Chromium. Parsing a piece that large at
// once took the tab past 5 GB in WebKit, so each piece is parsed in slices of this size. A slice is a view, not a copy.
const MAX_SLICE_BYTE_COUNT = 1_048_576;

const MAX_ISSUE_VALUE_LENGTH = 50; // A value shown with an issue is cut short past this, because one never closed can run to the end of the text.

const DEFAULT_RECORD_BUFFER_SIZE = 10_000;

const RECORD_TOO_LONG_ERROR_CODE = 'CSV_MAX_RECORD_SIZE'; // csv-parse's code for a record longer than the longest allowed.

// ── Tools ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export class Tool implements ParserInterface {
    private readonly toolConfigs;

    constructor(toolConfigs: ToolConfig[]) {
        this.toolConfigs = toolConfigs;
    }

    /**
     * Parse stream. Reads delimited text from the stream. The caller owns the stream and its fetch, so a failed fetch is
     * the caller's to report. Aborting the signal stops the read and rejects with the signal's reason. A record the
     * parser cannot read is skipped and reported as an issue in the summary, as 'parsePreview' does, so one bad record
     * does not stop the read. Each record says the line it ends on, so an issue can say where its record starts.
     */
    async *parseStream(stream: ReadableStream<Uint8Array>, options: ParseStreamOptions): AsyncGenerator<ParsedRecordsChunk, ParseStreamSummary, undefined> {
        options.abortSignal.throwIfAborted();
        const recordsPerChunk = Math.max(1, Math.floor(options.chunkSize ?? DEFAULT_RECORD_BUFFER_SIZE));
        const { addIssue, summariseIssues } = constructIssueCollector();
        const readingConfig = options.delimitedTextReadingConfig ?? DEFAULT_DELIMITED_TEXT_READING_CONFIG;
        const { recordLimit } = readingConfig;
        let isRecordTooLong = false;
        let lastEndLineNumber = readingConfig.skippedLineCount; // The line the last record, read or skipped, ends on.
        const skipRecord = (error: ParseError | undefined): void => {
            if (error == null || isRecordTooLong) return;
            isRecordTooLong = error.code === RECORD_TOO_LONG_ERROR_CODE;
            addIssue(constructParseIssue(error, lastEndLineNumber + 1, !isRecordTooLong));
            if (error.code === 'CSV_INVALID_CLOSING_QUOTE') return; // The parser still holds the quote open, so its record has not ended.
            if (error.lines != null) lastEndLineNumber = error.lines;
        };
        const parser = parse({
            ...DEFAULT_OPTIONS,
            ...constructReadingOptions(readingConfig),
            cast: castValue,
            delimiter: listValueDelimiterCharacters(options.valueDelimiterId), // Several typed delimiters all split values at once.
            on_record: (record, context) => {
                lastEndLineNumber = context.lines;
                return record;
            },
            on_skip: (error): undefined => {
                skipRecord(error);
            },
            skip_records_with_error: true
        });
        allowParserToEnd(parser);
        const output = collectParserOutput(parser);
        // The parser ends itself at the record limit, and reads nothing sensible after a record longer than the longest
        // allowed, so the read stops at either.
        const isStopped = (): boolean => isRecordTooLong || (recordLimit !== undefined && parser.info.records >= recordLimit);
        const reader = stream.getReader();
        // The stream may not be tied to the signal, so an abort cancels the read rather than waiting for the next piece.
        const cancelRead = (): void => {
            void reader.cancel(options.abortSignal.reason).catch(ignoreCancelFailure);
        };
        options.abortSignal.addEventListener('abort', cancelRead, { once: true });

        try {
            const decoder = await constructTextDecoder(options.encodingId, this.toolConfigs);
            let byteCount = 0;
            let hasWrittenText = false;
            let replacementCharacterCount = 0;
            let result = await reader.read();
            while (!result.done && !isStopped()) {
                byteCount += result.value.length;
                for (let sliceStart = 0; sliceStart < result.value.length && !isStopped(); sliceStart += MAX_SLICE_BYTE_COUNT) {
                    options.abortSignal.throwIfAborted();
                    const decodedSlice = decoder.decode(result.value.subarray(sliceStart, sliceStart + MAX_SLICE_BYTE_COUNT), { stream: true });
                    if (decodedSlice.length === 0) continue;
                    hasWrittenText = true;
                    replacementCharacterCount += countReplacementCharacters(decodedSlice);
                    // The parser's buffer is full, so the read waits until it empties. A parser that has stopped never
                    // empties it, and what it read is handed over after the loop.
                    if (!parser.write(decodedSlice) && !isStopped() && output.error == null) await waitForParser(parser, 'drain');
                    if (!isStopped()) yield* takeChunks(output, recordsPerChunk, options.abortSignal, false);
                }
                if (!isStopped()) result = await reader.read();
            }
            options.abortSignal.throwIfAborted();
            // The read stopped early, so the rest of the item was not read. The records the parser has read and not yet
            // announced are taken from it here, because it is given no more text and is not ended.
            if (isStopped()) {
                takeParserRecords(parser, output);
                yield* takeChunks(output, recordsPerChunk, options.abortSignal, true);
                return { ...constructSummary(parser), ...summariseIssues(), isComplete: false, replacementCharacterCount };
            }

            const finalText = decoder.decode();
            if (finalText.length > 0) {
                parser.write(finalText);
                hasWrittenText = true;
                replacementCharacterCount += countReplacementCharacters(finalText);
            }
            // 'csv-parse' fails when it is ended with nothing written, with '"listener" argument must be a function'. A
            // stream with no text is summarised here instead, and its parser is dropped without being ended.
            if (!hasWrittenText) {
                return {
                    byteCount,
                    commentLineCount: 0,
                    emptyLineCount: 0,
                    issueCount: 0,
                    issues: [],
                    lineCount: 0,
                    nonUniformRecordCount: 0,
                    recordCount: 0,
                    replacementCharacterCount: 0
                };
            }
            parser.end();
            if (output.error == null) await waitForParser(parser, 'end');
            yield* takeChunks(output, recordsPerChunk, options.abortSignal, true);
            return { ...constructSummary(parser), ...summariseIssues(), replacementCharacterCount };
        } finally {
            options.abortSignal.removeEventListener('abort', cancelRead);
            parser.removeAllListeners();
            void reader.cancel().catch(ignoreCancelFailure); // Releases the item when the receiver stops before the end. A stream already read through ignores it.
        }
    }

    /**
     * Parse preview. Reads the text decoded from the preview's bytes with the decoder 'parseStream' uses. 'isComplete'
     * says whether the preview is the whole file rather than its start, so a quote still open at its end is an error
     * rather than a value the preview cut off.
     */
    async parsePreview(bytes: Uint8Array, options: ParsePreviewOptions): Promise<ParsePreviewResult> {
        // The choice of delimiter is shared, so every parser makes it the same way.
        const decoder = await constructTextDecoder(options.encodingId, this.toolConfigs);
        const readingConfig = options.delimitedTextReadingConfig ?? DEFAULT_DELIMITED_TEXT_READING_CONFIG;
        return await parseDelimitedPreview(bytes, options, decoder, ({ text }, delimiter, isComplete) => parseTextWithDelimiter(text, delimiter, isComplete, readingConfig));
    }

    /**
     * Audit stream. Reads the records as 'parseStream' does and audits their values with the shared reader library,
     * 'dpuse-reader-shared', so no record is handed over to be audited. Yields the number of records in each chunk
     * once it is audited, and returns the audit for the caller to complete.
     */
    async *auditStream(stream: ReadableStream<Uint8Array>, options: AuditStreamOptions): AsyncGenerator<{ recordCount: number }, StreamAudit, undefined> {
        const { auditParsedStream } = await loadReaderShared(this.toolConfigs);
        return yield* auditParsedStream(this.parseStream(stream, options), options.hasHeaders);
    }
}

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────────────────────────────

// A value with nothing written, such as ',,', is null. An empty quoted value, '""', stays an empty string, so the two
// can still be told apart.
function castValue(value: string, context: InfoField): string | null {
    return value === '' && !context.quoting ? null : value;
}

// The settings the user chose, as the options csv-parse takes. A record with fewer or more values than the first is
// read and counted unless the user chose to leave it out, which csv-parse does by not relaxing that count: the record
// is then an error, so it is skipped and reported as the other unreadable records are. 'to' is left out with no limit,
// because csv-parse fails when it is set to undefined. A comment is a whole line, as the other parsers read one, so a
// comment character part way along a line stays in its value.
function constructReadingOptions(readingConfig: DelimitedTextReadingConfig): Options {
    const { escapeCharacter, quoteCharacter, recordDelimiter, recordLimit, trimSpacesId, unevenRecordsId } = readingConfig;
    return {
        comment: readingConfig.commentCharacter,
        comment_no_infix: true,
        escape: escapeCharacter ?? (quoteCharacter === '' ? '"' : quoteCharacter),
        from_line: readingConfig.skippedLineCount + 1,
        ltrim: trimSpacesId === 'start' || trimSpacesId === 'both',
        max_record_size: readingConfig.maxRecordLength ?? 0,
        quote: quoteCharacter === '' ? false : quoteCharacter,
        record_delimiter: recordDelimiter === undefined ? [] : [recordDelimiter],
        relax_column_count_less: unevenRecordsId === 'keep' || unevenRecordsId === 'skipLonger',
        relax_column_count_more: unevenRecordsId === 'keep' || unevenRecordsId === 'skipShorter',
        relax_quotes: readingConfig.hasRelaxedQuotes,
        rtrim: trimSpacesId === 'end' || trimSpacesId === 'both',
        skip_empty_lines: readingConfig.shouldSkipEmptyLines,
        skip_records_with_empty_values: readingConfig.shouldSkipEmptyRecords,
        trim: trimSpacesId === 'both',
        ...(recordLimit !== undefined && { to: recordLimit })
    };
}

// csv-parse's browser build has no 'destroy' method, which it registers as a listener when it ends itself at the record
// limit, and registering nothing fails. An empty one lets it end.
function allowParserToEnd(parser: Parser): void {
    (parser as { destroy?: () => void }).destroy ??= (): void => {
        // Nothing to do.
    };
}

//#region: Parse stream helpers.

// Collects the records the parser has read, and its error if it fails. The 'readable' handler takes every record as soon
// as it is ready, so the parser's own buffer never fills while records wait to be handed over.
function collectParserOutput(parser: Parser): ParserOutput {
    const output: ParserOutput = { error: undefined, records: [] };
    parser.on('readable', () => {
        takeParserRecords(parser, output);
    });
    parser.on('error', (error) => {
        output.error = error;
    });
    return output;
}

function takeParserRecords(parser: Parser, output: ParserOutput): void {
    let record: ParsedRecord | null;
    while ((record = parser.read() as ParsedRecord | null) != null) output.records.push(record);
}

// A stream that has already failed fails again when it is cancelled, and a stream can fail to cancel. Either way the
// read's own failure is the one reported, so this one is dropped, rather than left as an error nothing handles.
function ignoreCancelFailure(): void {
    // Nothing to do.
}

// Hands over what the parser has read, a chunk at a time, or fails with its error. Only full chunks go until the text
// has all been parsed, then the rest goes too. The abort is checked before each chunk, because a receiver can abort
// between asking for one chunk and the next.
function* takeChunks(output: ParserOutput, recordsPerChunk: number, abortSignal: AbortSignal, isFinal: boolean): Generator<ParsedRecordsChunk> {
    if (output.error != null) throw output.error;
    while (output.records.length >= recordsPerChunk || (isFinal && output.records.length > 0)) {
        abortSignal.throwIfAborted();
        yield { records: output.records.splice(0, recordsPerChunk), typeId: 'parsingRecordArray' };
    }
}

// Settles when the parser emits the event, or fails. A parser that has already failed emits neither, so the caller checks
// for a failure before waiting, and again after.
function waitForParser(parser: Parser, eventName: 'drain' | 'end'): Promise<void> {
    return new Promise((resolve) => {
        const settle = (): void => {
            parser.removeListener(eventName, settle);
            parser.removeListener('error', settle);
            resolve();
        };
        parser.once(eventName, settle);
        parser.once('error', settle);
    });
}

/** Construct summary. The caller adds the issues and unreadable characters, which the parser does not count. */
function constructSummary(parser: Parser | undefined): Omit<ParseStreamSummary, 'issueCount' | 'issues' | 'replacementCharacterCount'> {
    return {
        byteCount: parser?.info.bytes ?? -1,
        commentLineCount: parser?.info.comment_lines ?? -1,
        emptyLineCount: parser?.info.empty_lines ?? -1,
        nonUniformRecordCount: parser?.info.invalid_field_length ?? -1,
        lineCount: parser?.info.lines ?? -1,
        recordCount: parser?.info.records ?? -1
    };
}

//#region: Parse text helpers.

// A record the parser cannot read is skipped and becomes an issue, so parsing carries on and finds every one. A preview
// cut short can stop part way through its last record, inside a quoted value that spans lines or not. A quote still
// open at the end of such a preview is therefore not an issue. In a whole file it is one. A last record cut off outside
// a quote reads as a record, so it is left out, because it was not read to its end. Otherwise a preview of the first
// 64 KB would count one record more than the same text read again, which ends at its last line ending. Records are taken as each is parsed, from
// 'data' events, because those still buffered are lost when an error stops the parser. Each record reports the line it
// ends on, so an issue can say where its record starts: the parser itself only says where it found the problem, which
// for a quote never closed is the end of the text.
function parseTextWithDelimiter(
    text: string,
    delimiter: ValueDelimiterId,
    isComplete: boolean,
    readingConfig: DelimitedTextReadingConfig
): Promise<{ issues: SampleIssue[]; records: ParsedRecord[] }> {
    return new Promise((resolve) => {
        const issues: SampleIssue[] = [];
        const records: ParsedRecord[] = [];
        let isRecordTooLong = false;
        let lastEndLineNumber = readingConfig.skippedLineCount; // The line the last record, read or skipped, ends on.
        let wasLastRecordRead = false; // The last thing the parser met was a record it read, not one it skipped or a quote left open.
        const isCut = !isComplete && text !== '' && !text.endsWith('\n') && !text.endsWith('\r');
        const finish = (): void => {
            const isLimitReached = readingConfig.recordLimit !== undefined && records.length >= readingConfig.recordLimit; // The read stopped before the cut, so its last record was read to its end.
            if (isCut && wasLastRecordRead && !isLimitReached) records.pop();
            resolve({ issues, records });
        };
        const addIssue = (error: ParseError | undefined, isRecordSkipped: boolean): void => {
            wasLastRecordRead = false;
            if (error == null || isRecordTooLong || (!isComplete && error.code === 'CSV_QUOTE_NOT_CLOSED')) return;
            isRecordTooLong = error.code === RECORD_TOO_LONG_ERROR_CODE; // The parser reads nothing sensible after it, so it is reported once and the read ends there.
            issues.push(constructParseIssue(error, lastEndLineNumber + 1, isRecordSkipped && !isRecordTooLong));
            if (error.code === 'CSV_INVALID_CLOSING_QUOTE') return; // The parser still holds the quote open, so its record has not ended.
            if (error.lines != null) lastEndLineNumber = error.lines;
        };
        const parser = parse({
            ...DEFAULT_OPTIONS,
            ...constructReadingOptions(readingConfig),
            cast: castValue,
            delimiter: listValueDelimiterCharacters(delimiter), // Several typed delimiters all split values at once.
            info: true,
            on_skip: (error): undefined => {
                addIssue(error, true);
            },
            skip_records_with_error: true
        });
        allowParserToEnd(parser);
        parser.on('data', ({ info, record }: { info: { lines: number }; record: ParsedRecord }) => {
            records.push(record);
            wasLastRecordRead = true;
            lastEndLineNumber = info.lines;
        });
        // Only an error the parser cannot skip past, such as a bad option, ends here.
        parser.on('error', (error: ParseError) => {
            addIssue(error, false);
            finish();
        });
        parser.on('end', () => {
            finish();
        });
        parser.write(text);
        parser.end();
    });
}

// Everything the parser says about where the problem is. It counts fields from 0, so the field is moved on by one. An
// invalid closing quote names the character it met only in its message. A record the parser skipped is a warning,
// because the records after it are still read. A quote never closed is an error, because it takes in the rest of the
// text, as is anything the parser could not skip past.
function constructParseIssue(error: ParseError, startLineNumber: number, isRecordSkipped: boolean): SampleIssue {
    const endLineNumber = error.lines;
    const closingQuoteCharacter = error.code === 'CSV_INVALID_CLOSING_QUOTE' ? /got "(.*?)" at line/u.exec(error.message)?.[1] : undefined;
    const value = typeof error.field === 'string' ? error.field : closingQuoteCharacter;
    return {
        endLineNumber: endLineNumber != null && endLineNumber > startLineNumber ? endLineNumber : undefined,
        fieldNumber: error.index == null ? undefined : error.index + 1,
        id: error.code ?? 'CSV_UNKNOWN_ERROR',
        lineNumber: endLineNumber == null ? undefined : Math.min(startLineNumber, endLineNumber),
        message: error.message,
        severityId: isRecordSkipped && error.code !== 'CSV_QUOTE_NOT_CLOSED' ? 'warning' : 'error',
        value: value != null && value.length > MAX_ISSUE_VALUE_LENGTH ? `${value.slice(0, MAX_ISSUE_VALUE_LENGTH)}…` : value
    };
}
