// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — CSV Source Connector (NEW-08)
//
// An offline file-content connector: pulls records from a CSV document
// supplied inline via config.csvContent (a string — deliberately NO
// filesystem access). Implements the ConnectorAdapter contract for id
// 'csv_source'.
//
// Config (stored per connection, JSON):
//   {
//     csvContent: string        // REQUIRED — the CSV document itself
//     idColumn:   string         // REQUIRED — CSV column holding the
//                                //   external record id
//     mapping?: Record<string, string> // optional CSV-column → data-key
//                                //   rename applied to output record data
//   }
//
// The RFC 4180 parser is REUSED from src/lib/crm/import-export-service.ts
// (quoted fields, escaped quotes, embedded commas/newlines, CRLF, BOM)
// instead of being duplicated here.
//
// Pull cursor: { offset: number } — the number of data rows already
// emitted. Batching is deterministic over the parsed document, so a
// run that fails mid-way resumes exactly at the persisted offset.
//
// No push capability: capabilities.push = false and no push() method.
// ═══════════════════════════════════════════════════════════════════

import { parseCsv } from '@/lib/crm/import-export-service';
import type {
  ConnectorAdapter,
  ConnectorContext,
  ConnectorTestResult,
  ExternalRecord,
  PullBatch,
} from './connector-registry';

interface CsvSourceConfig {
  csvContent?: unknown;
  idColumn?: unknown;
  mapping?: unknown;
}

interface ParsedSource {
  header: string[];
  dataRows: string[][];
  rowLines: number[];
  mapping: Record<string, string>;
  idIndex: number;
}

function parseSource(config: CsvSourceConfig): ParsedSource {
  if (typeof config.csvContent !== 'string' || config.csvContent.trim() === '') {
    throw new Error('csv_source: config.csvContent is required (the CSV document as a string — no filesystem access)');
  }
  if (typeof config.idColumn !== 'string' || config.idColumn.trim() === '') {
    throw new Error('csv_source: config.idColumn is required (the CSV column that holds the external record id)');
  }
  const idColumn = config.idColumn.trim();
  const mapping: Record<string, string> =
    config.mapping && typeof config.mapping === 'object' && !Array.isArray(config.mapping)
      ? Object.fromEntries(
          Object.entries(config.mapping as Record<string, unknown>)
            .filter((entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string')
        )
      : {};

  const { rows, rowLines } = parseCsv(config.csvContent);
  if (rows.length === 0) {
    throw new Error('csv_source: the CSV document is empty');
  }
  const header = rows[0].map((column) => column.trim());
  const idIndex = header.findIndex((column) => column === idColumn);
  if (idIndex === -1) {
    throw new Error(`csv_source: id column "${idColumn}" was not found in the CSV header (found: ${header.join(', ') || '(empty)'})`);
  }
  return { header, dataRows: rows.slice(1), rowLines: rowLines.slice(1), mapping, idIndex };
}

function csvLineOf(source: ParsedSource, index: number): number {
  return source.rowLines[index] ?? index + 2;
}

function recordAt(source: ParsedSource, index: number): ExternalRecord {
  const row = source.dataRows[index];
  const rawId = row?.[source.idIndex];
  const externalId = typeof rawId === 'string' ? rawId.trim() : '';
  if (!externalId) {
    throw new Error(`csv_source: data row at line ${csvLineOf(source, index)} has an empty value in id column "${source.header[source.idIndex]}"`);
  }
  const data: Record<string, unknown> = {};
  source.header.forEach((column, columnIndex) => {
    const key = source.mapping[column] ?? column;
    data[key] = row[columnIndex] ?? '';
  });
  return { externalId, data };
}

export const csvSourceConnector: ConnectorAdapter = {
  id: 'csv_source',
  label: 'CSV Document (inline)',
  description:
    'Import leads from a CSV document pasted into the connection config. Uses the RFC 4180 parser shared with CRM import (quoted fields, escaped quotes, CRLF, BOM). Read-only: records can be pulled but never pushed back.',
  capabilities: { pull: true, push: false },
  activationRequirements: [
    'config.csvContent — the CSV document as text (there is no filesystem or URL access)',
    'config.idColumn — the CSV header naming the column that uniquely identifies each record',
    'Optional config.mapping — an object renaming CSV columns before field mapping (CSV column → data key)',
    'A header row is required; every data row must have a value in the id column',
    'Field mapping to lead fields is configured on the connection (source = CSV data key, target = lead field, transform)',
  ],

  async testConnection(ctx: ConnectorContext): Promise<ConnectorTestResult> {
    try {
      const source = parseSource(ctx.config as CsvSourceConfig);
      return {
        ok: true,
        detail: `CSV source ready: ${source.header.length} column(s), ${source.dataRows.length} data row(s), id column "${source.header[source.idIndex]}".`,
      };
    } catch (error) {
      return {
        ok: false,
        detail: error instanceof Error ? error.message : 'CSV source validation failed for an unknown reason.',
      };
    }
  },

  async pull(ctx: ConnectorContext, cursor: unknown, batchLimit: number): Promise<PullBatch> {
    const source = parseSource(ctx.config as CsvSourceConfig);
    const offset =
      cursor && typeof cursor === 'object' && typeof (cursor as { offset?: unknown }).offset === 'number'
        ? Math.max(0, Math.floor((cursor as { offset: number }).offset))
        : 0;
    const limit = Math.max(1, batchLimit);
    const end = Math.min(source.dataRows.length, offset + limit);
    const records: ExternalRecord[] = [];
    for (let index = offset; index < end; index++) {
      records.push(recordAt(source, index));
    }
    return {
      records,
      nextCursor: { offset: end },
      hasMore: end < source.dataRows.length,
    };
  },
};
