'use client';

// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — CRM Tab (NEW-05, issue #211)
//
// The CRM workspace: companies + lead associations, custom fields,
// saved views, CSV import/export, duplicate detection & merge, and
// custom pipeline stages. Everything is tenant-scoped server-side;
// this tab only surfaces honest results, errors and empty states.
// ═══════════════════════════════════════════════════════════════════

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Textarea } from '@/components/ui/textarea';

type SectionId = 'companies' | 'fields' | 'views' | 'importexport' | 'dedupe' | 'stages';

const SECTIONS: { id: SectionId; label: string }[] = [
  { id: 'companies', label: 'Companies' },
  { id: 'fields', label: 'Custom Fields' },
  { id: 'views', label: 'Saved Views' },
  { id: 'importexport', label: 'Import / Export' },
  { id: 'dedupe', label: 'Duplicates' },
  { id: 'stages', label: 'Custom Stages' },
];

const ENTITY_TYPES = ['lead', 'company', 'deal'] as const;
const FIELD_TYPES = [
  'text', 'number', 'date', 'select', 'multiselect', 'boolean', 'url', 'email',
] as const;

interface CompanyRecord {
  id: string;
  name: string;
  domain: string | null;
  industry: string | null;
  leadCompany: { id: string }[];
}

interface DefinitionRecord {
  id: string;
  entityType: string;
  apiName: string;
  label: string;
  fieldType: string;
  options: string;
  isActive: boolean;
}

interface SavedViewRecord {
  id: string;
  name: string;
  entityType: string;
  isShared: boolean;
}

interface DuplicateCandidate {
  primary: { id: string; businessName: string; email: string | null };
  duplicate: { id: string; businessName: string; email: string | null };
  score: number;
  reason: string;
}

interface StageRecord {
  id: string;
  name: string;
  order: number;
  color: string | null;
}

interface ImportResult {
  dryRun: boolean;
  totalRows: number;
  created: number;
  skipped: { line: number; reason: string }[];
  errors: { line: number; reason: string }[];
}

async function callJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error || 'Request failed.');
  return data;
}

export default function CrmTab() {
  const [section, setSection] = useState<SectionId>('companies');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Companies
  const [companies, setCompanies] = useState<CompanyRecord[]>([]);
  const [companySearch, setCompanySearch] = useState('');
  const [newCompany, setNewCompany] = useState({ name: '', domain: '', industry: '' });

  // Custom fields
  const [definitions, setDefinitions] = useState<DefinitionRecord[]>([]);
  const [cfEntityType, setCfEntityType] = useState<string>('lead');
  const [newDefinition, setNewDefinition] = useState({
    entityType: 'lead', apiName: '', label: '', fieldType: 'text', options: '',
  });

  // Saved views
  const [views, setViews] = useState<SavedViewRecord[]>([]);
  const [newView, setNewView] = useState({ name: '', entityType: 'lead', field: 'stage', op: 'eq', value: '' });
  const [appliedQuery, setAppliedQuery] = useState<string | null>(null);

  // Import / export
  const [csvText, setCsvText] = useState('');
  const [importResult, setImportResult] = useState<ImportResult | null>(null);

  // Dedupe
  const [candidates, setCandidates] = useState<DuplicateCandidate[]>([]);

  // Stages
  const [stages, setStages] = useState<StageRecord[]>([]);
  const [newStage, setNewStage] = useState({ name: '', order: '0', color: '#22c55e' });

  const run = useCallback(async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      setBusy(false);
    }
  }, []);

  const loadCompanies = useCallback(async (search: string) => {
    const data = await callJson<{ companies: CompanyRecord[] }>(
      `/api/crm/companies${search ? `?search=${encodeURIComponent(search)}` : ''}`
    );
    setCompanies(data.companies ?? []);
  }, []);

  const loadDefinitions = useCallback(async (entityType: string) => {
    const data = await callJson<{ definitions: DefinitionRecord[] }>(
      `/api/crm/custom-fields?entityType=${entityType}`
    );
    setDefinitions(data.definitions ?? []);
  }, []);

  const loadViews = useCallback(async () => {
    const data = await callJson<{ views: SavedViewRecord[] }>('/api/crm/saved-views');
    setViews(data.views ?? []);
  }, []);

  const loadStages = useCallback(async () => {
    const data = await callJson<{ stages: StageRecord[] }>('/api/crm/stages');
    setStages(data.stages ?? []);
  }, []);

  useEffect(() => {
    void run(() => loadCompanies(''));
    void run(() => loadViews());
     
  }, []);

  useEffect(() => {
    if (section === 'fields') void run(() => loadDefinitions(cfEntityType));
    if (section === 'stages') void run(() => loadStages());
    if (section === 'companies') void run(() => loadCompanies(companySearch));
     
  }, [section]);

  const associateLead = (companyId: string, companyName: string) => {
    const leadId = window.prompt(`Lead ID to associate with "${companyName}"`);
    if (!leadId) return;
    const relationship = window.prompt('Relationship (contact, primary, partner, vendor)', 'contact');
    if (relationship === null) return;
    void run(async () => {
      await callJson(`/api/crm/companies/${companyId}/leads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leadId, relationship }),
      });
      await loadCompanies(companySearch);
    });
  };

  const disassociateLead = (companyId: string, companyName: string) => {
    const leadId = window.prompt(`Lead ID to remove from "${companyName}"`);
    if (!leadId) return;
    void run(async () => {
      await callJson(`/api/crm/companies/${companyId}/leads?leadId=${encodeURIComponent(leadId)}`, {
        method: 'DELETE',
      });
      await loadCompanies(companySearch);
    });
  };

  const deleteCompany = (companyId: string, companyName: string) => {
    if (!window.confirm(`Delete company "${companyName}"?`)) return;
    void run(async () => {
      await callJson(`/api/crm/companies/${companyId}`, { method: 'DELETE' });
      await loadCompanies(companySearch);
    });
  };

  const applyView = (viewId: string) => {
    void run(async () => {
      const data = await callJson<{ query: unknown }>(`/api/crm/saved-views/${viewId}`);
      setAppliedQuery(JSON.stringify(data.query, null, 2));
    });
  };

  const doImport = (dryRun: boolean) => {
    void run(async () => {
      const data = await callJson<ImportResult>('/api/crm/leads/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ csv: csvText, dryRun }),
      });
      setImportResult(data);
    });
  };

  const doExport = () => {
    window.open('/api/crm/leads/export', '_blank');
  };

  const scanDuplicates = () => {
    void run(async () => {
      const data = await callJson<{ candidates: DuplicateCandidate[] }>('/api/crm/leads/dedupe');
      setCandidates(data.candidates ?? []);
    });
  };

  const mergePair = (primaryId: string, duplicateId: string) => {
    if (!window.confirm('Merge the duplicate into the primary lead? The duplicate is deactivated, not deleted.')) {
      return;
    }
    void run(async () => {
      await callJson('/api/crm/leads/merge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ primaryId, duplicateId }),
      });
      await scanDuplicates();
    });
  };

  const assignStage = (stageId: string, stageName: string) => {
    const leadId = window.prompt(`Lead ID to assign stage "${stageName}"`);
    if (!leadId) return;
    void run(async () => {
      await callJson('/api/crm/stages/assign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leadId, customStageId: stageId }),
      });
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-1">
        {SECTIONS.map((s) => (
          <Button
            key={s.id}
            size="sm"
            variant={section === s.id ? 'default' : 'outline'}
            onClick={() => { setSection(s.id); setError(null); }}
          >
            {s.label}
          </Button>
        ))}
      </div>

      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      {busy && <p className="text-sm text-muted-foreground">Working…</p>}

      {section === 'companies' && (
        <>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Companies</CardTitle>
              <p className="text-xs text-muted-foreground">
                Companies in your workspace. A company with leads still associated cannot be deleted.
              </p>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  aria-label="Company name"
                  className="h-8 w-44"
                  placeholder="Company name"
                  value={newCompany.name}
                  onChange={(e) => setNewCompany((c) => ({ ...c, name: e.target.value }))}
                />
                <Input
                  aria-label="Domain"
                  className="h-8 w-44"
                  placeholder="domain (acme.com)"
                  value={newCompany.domain}
                  onChange={(e) => setNewCompany((c) => ({ ...c, domain: e.target.value }))}
                />
                <Input
                  aria-label="Industry"
                  className="h-8 w-40"
                  placeholder="industry"
                  value={newCompany.industry}
                  onChange={(e) => setNewCompany((c) => ({ ...c, industry: e.target.value }))}
                />
                <Button
                  size="sm"
                  disabled={busy || !newCompany.name.trim()}
                  onClick={() =>
                    void run(async () => {
                      await callJson('/api/crm/companies', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(newCompany),
                      });
                      setNewCompany({ name: '', domain: '', industry: '' });
                      await loadCompanies(companySearch);
                    })
                  }
                >
                  Add company
                </Button>
              </div>
              <div className="flex items-center gap-2">
                <Input
                  aria-label="Search companies"
                  className="h-8 w-56"
                  placeholder="search by name or domain…"
                  value={companySearch}
                  onChange={(e) => setCompanySearch(e.target.value)}
                />
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => loadCompanies(companySearch))}>
                  Search
                </Button>
              </div>
            </CardContent>
          </Card>
          {companies.length === 0 ? (
            <p className="text-sm text-muted-foreground">No companies found. Add the first one above.</p>
          ) : (
            <ul className="space-y-2">
              {companies.map((company) => (
                <li key={company.id}>
                  <Card>
                    <CardContent className="flex flex-wrap items-center gap-2 pt-4">
                      <span className="text-sm font-medium">{company.name}</span>
                      {company.domain && <Badge variant="outline" className="text-xs">{company.domain}</Badge>}
                      {company.industry && <span className="text-xs text-muted-foreground">{company.industry}</span>}
                      <span className="text-xs text-muted-foreground">
                        {company.leadCompany.length} associated lead(s)
                      </span>
                      <div className="ml-auto flex gap-1">
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => associateLead(company.id, company.name)}>
                          Associate lead
                        </Button>
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => disassociateLead(company.id, company.name)}>
                          Remove lead
                        </Button>
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => deleteCompany(company.id, company.name)}>
                          Delete
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {section === 'fields' && (
        <>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Custom Fields</CardTitle>
              <p className="text-xs text-muted-foreground">
                Workspace custom fields per entity. apiName is permanent once created; deactivation is soft.
              </p>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="Entity type"
                  className="h-8 rounded-md border bg-background text-sm"
                  value={newDefinition.entityType}
                  onChange={(e) => setNewDefinition((d) => ({ ...d, entityType: e.target.value }))}
                >
                  {ENTITY_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
                <Input
                  aria-label="Label"
                  className="h-8 w-36"
                  placeholder="Label"
                  value={newDefinition.label}
                  onChange={(e) => setNewDefinition((d) => ({ ...d, label: e.target.value }))}
                />
                <Input
                  aria-label="apiName"
                  className="h-8 w-36"
                  placeholder="api_name"
                  value={newDefinition.apiName}
                  onChange={(e) => setNewDefinition((d) => ({ ...d, apiName: e.target.value }))}
                />
                <select
                  aria-label="Field type"
                  className="h-8 rounded-md border bg-background text-sm"
                  value={newDefinition.fieldType}
                  onChange={(e) => setNewDefinition((d) => ({ ...d, fieldType: e.target.value }))}
                >
                  {FIELD_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
                {(newDefinition.fieldType === 'select' || newDefinition.fieldType === 'multiselect') && (
                  <Input
                    aria-label="Options (comma-separated)"
                    className="h-8 w-52"
                    placeholder="options, comma-separated"
                    value={newDefinition.options}
                    onChange={(e) => setNewDefinition((d) => ({ ...d, options: e.target.value }))}
                  />
                )}
                <Button
                  size="sm"
                  disabled={busy || !newDefinition.label.trim() || !newDefinition.apiName.trim()}
                  onClick={() =>
                    void run(async () => {
                      const options = newDefinition.options
                        .split(',')
                        .map((o) => o.trim())
                        .filter(Boolean);
                      await callJson('/api/crm/custom-fields', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          ...newDefinition,
                          options:
                            newDefinition.fieldType === 'select' || newDefinition.fieldType === 'multiselect'
                              ? options
                              : undefined,
                        }),
                      });
                      setNewDefinition({ entityType: newDefinition.entityType, apiName: '', label: '', fieldType: 'text', options: '' });
                      await loadDefinitions(newDefinition.entityType);
                    })
                  }
                >
                  Add field
                </Button>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">Entity</span>
                <select
                  aria-label="Filter by entity type"
                  className="h-8 rounded-md border bg-background text-sm"
                  value={cfEntityType}
                  onChange={(e) => {
                    setCfEntityType(e.target.value);
                    void run(() => loadDefinitions(e.target.value));
                  }}
                >
                  {ENTITY_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              </div>
            </CardContent>
          </Card>
          {definitions.length === 0 ? (
            <p className="text-sm text-muted-foreground">No custom fields for this entity yet.</p>
          ) : (
            <ul className="space-y-2">
              {definitions.map((definition) => (
                <li key={definition.id}>
                  <Card>
                    <CardContent className="flex flex-wrap items-center gap-2 pt-4">
                      <span className="text-sm font-medium">{definition.label}</span>
                      <Badge variant="outline" className="text-xs">{definition.apiName}</Badge>
                      <Badge variant="outline" className="text-xs">{definition.fieldType}</Badge>
                      {definition.fieldType === 'select' || definition.fieldType === 'multiselect' ? (
                        <span className="text-xs text-muted-foreground">{definition.options}</span>
                      ) : null}
                      <div className="ml-auto">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              await callJson(`/api/crm/custom-fields/${definition.id}`, { method: 'DELETE' });
                              await loadDefinitions(cfEntityType);
                            })
                          }
                        >
                          Deactivate
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {section === 'views' && (
        <>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Saved Views</CardTitle>
              <p className="text-xs text-muted-foreground">
                Advanced filters saved per entity. Applying a view returns the filter description the
                lead list consumes — fields outside the safe whitelist are rejected.
              </p>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  aria-label="View name"
                  className="h-8 w-40"
                  placeholder="View name"
                  value={newView.name}
                  onChange={(e) => setNewView((v) => ({ ...v, name: e.target.value }))}
                />
                <select
                  aria-label="View entity type"
                  className="h-8 rounded-md border bg-background text-sm"
                  value={newView.entityType}
                  onChange={(e) => setNewView((v) => ({ ...v, entityType: e.target.value }))}
                >
                  {ENTITY_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
                <Input
                  aria-label="Filter field"
                  className="h-8 w-32"
                  placeholder="field (stage)"
                  value={newView.field}
                  onChange={(e) => setNewView((v) => ({ ...v, field: e.target.value }))}
                />
                <select
                  aria-label="Filter op"
                  className="h-8 rounded-md border bg-background text-sm"
                  value={newView.op}
                  onChange={(e) => setNewView((v) => ({ ...v, op: e.target.value }))}
                >
                  {['eq', 'ne', 'contains', 'gt', 'lt', 'gte', 'lte', 'in', 'between'].map((op) => (
                    <option key={op} value={op}>{op}</option>
                  ))}
                </select>
                <Input
                  aria-label="Filter value"
                  className="h-8 w-32"
                  placeholder="value"
                  value={newView.value}
                  onChange={(e) => setNewView((v) => ({ ...v, value: e.target.value }))}
                />
                <Button
                  size="sm"
                  disabled={busy || !newView.name.trim()}
                  onClick={() =>
                    void run(async () => {
                      await callJson('/api/crm/saved-views', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          name: newView.name,
                          entityType: newView.entityType,
                          filters: newView.value
                            ? [{ field: newView.field, op: newView.op, value: newView.value }]
                            : [],
                        }),
                      });
                      setNewView({ ...newView, name: '', value: '' });
                      await loadViews();
                    })
                  }
                >
                  Save view
                </Button>
              </div>
            </CardContent>
          </Card>
          {views.length === 0 ? (
            <p className="text-sm text-muted-foreground">No saved views yet. Create one above.</p>
          ) : (
            <ul className="space-y-2">
              {views.map((view) => (
                <li key={view.id}>
                  <Card>
                    <CardContent className="flex flex-wrap items-center gap-2 pt-4">
                      <span className="text-sm font-medium">{view.name}</span>
                      <Badge variant="outline" className="text-xs">{view.entityType}</Badge>
                      {view.isShared && <Badge className="text-xs">shared</Badge>}
                      <div className="ml-auto flex gap-1">
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => applyView(view.id)}>
                          Apply
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              await callJson(`/api/crm/saved-views/${view.id}`, { method: 'DELETE' });
                              await loadViews();
                            })
                          }
                        >
                          Delete
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                </li>
              ))}
            </ul>
          )}
          {appliedQuery && (
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">Applied view (structured query)</CardTitle>
              </CardHeader>
              <CardContent>
                <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">{appliedQuery}</pre>
              </CardContent>
            </Card>
          )}
        </>
      )}

      {section === 'importexport' && (
        <>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Import leads from CSV</CardTitle>
              <p className="text-xs text-muted-foreground">
                Allowed headers: Business Name, Owner Name, Website, Email, Phone, City, Country,
                Niche, Source, Notes, Tags (case-insensitive). Use Dry run to validate without
                writing. Duplicates are detected in-file and against existing leads.
              </p>
            </CardHeader>
            <CardContent className="space-y-3">
              <input
                type="file"
                accept=".csv,text/csv"
                className="block w-full max-w-md text-xs text-muted-foreground"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const text = await file.text();
                  setCsvText(text);
                  setImportResult(null);
                }}
              />
              <Textarea
                aria-label="CSV content"
                placeholder="Paste CSV content here…"
                value={csvText}
                onChange={(e) => setCsvText(e.target.value)}
                rows={5}
              />
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" disabled={busy || !csvText.trim()} onClick={() => doImport(true)}>
                  Dry run
                </Button>
                <Button size="sm" disabled={busy || !csvText.trim()} onClick={() => doImport(false)}>
                  Import
                </Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={doExport}>
                  Export leads (CSV)
                </Button>
              </div>
            </CardContent>
          </Card>
          {importResult && (
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">
                  {importResult.dryRun ? 'Dry run result' : 'Import result'} — {importResult.created} of{' '}
                  {importResult.totalRows} row(s) {importResult.dryRun ? 'would be created' : 'created'}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-xs">
                {importResult.errors.length === 0 && importResult.skipped.length === 0 ? (
                  <p className="text-muted-foreground">No row errors or duplicates.</p>
                ) : (
                  <>
                    {importResult.errors.length > 0 && (
                      <div>
                        <p className="font-medium">Errors</p>
                        <ul className="list-disc pl-4">
                          {importResult.errors.map((e, i) => (
                            <li key={`err-${i}`}>Line {e.line}: {e.reason}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {importResult.skipped.length > 0 && (
                      <div>
                        <p className="font-medium">Skipped (duplicates)</p>
                        <ul className="list-disc pl-4">
                          {importResult.skipped.map((s, i) => (
                            <li key={`skip-${i}`}>Line {s.line}: {s.reason}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </>
                )}
              </CardContent>
            </Card>
          )}
        </>
      )}

      {section === 'dedupe' && (
        <>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Duplicate leads</CardTitle>
              <p className="text-xs text-muted-foreground">
                Candidates are keyed on normalized business name plus the domain from website or
                email. Merging moves associations, custom field values, activities, tasks and
                communications to the primary lead and deactivates the duplicate — nothing is deleted.
              </p>
            </CardHeader>
            <CardContent>
              <Button size="sm" disabled={busy} onClick={scanDuplicates}>
                Scan for duplicates
              </Button>
            </CardContent>
          </Card>
          {candidates.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No duplicate candidates. Run a scan to check your active leads.
            </p>
          ) : (
            <ul className="space-y-2">
              {candidates.map((candidate, i) => (
                <li key={`${candidate.primary.id}-${candidate.duplicate.id}-${i}`}>
                  <Card>
                    <CardContent className="space-y-2 pt-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline" className="text-xs">score {candidate.score.toFixed(2)}</Badge>
                        <span className="text-xs text-muted-foreground">{candidate.reason}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-sm">
                        <span className="font-medium">{candidate.primary.businessName}</span>
                        <span className="text-xs text-muted-foreground">({candidate.primary.id})</span>
                        <span className="text-muted-foreground">keeps</span>
                        <span className="font-medium">{candidate.duplicate.businessName}</span>
                        <span className="text-xs text-muted-foreground">({candidate.duplicate.id})</span>
                        <span className="text-muted-foreground">merges in</span>
                      </div>
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() => mergePair(candidate.primary.id, candidate.duplicate.id)}
                      >
                        Merge
                      </Button>
                    </CardContent>
                  </Card>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {section === 'stages' && (
        <>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Custom pipeline stages</CardTitle>
              <p className="text-xs text-muted-foreground">
                Workspace-specific stages on top of the standard pipeline. A stage that leads are
                still assigned to cannot be deleted.
              </p>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  aria-label="Stage name"
                  className="h-8 w-40"
                  placeholder="Stage name"
                  value={newStage.name}
                  onChange={(e) => setNewStage((s) => ({ ...s, name: e.target.value }))}
                />
                <Input
                  aria-label="Stage order"
                  className="h-8 w-20"
                  type="number"
                  placeholder="order"
                  value={newStage.order}
                  onChange={(e) => setNewStage((s) => ({ ...s, order: e.target.value }))}
                />
                <input
                  aria-label="Stage color"
                  type="color"
                  className="h-8 w-10 rounded-md border bg-background"
                  value={newStage.color}
                  onChange={(e) => setNewStage((s) => ({ ...s, color: e.target.value }))}
                />
                <Button
                  size="sm"
                  disabled={busy || !newStage.name.trim()}
                  onClick={() =>
                    void run(async () => {
                      await callJson('/api/crm/stages', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          name: newStage.name,
                          order: Number(newStage.order) || 0,
                          color: newStage.color,
                        }),
                      });
                      setNewStage({ name: '', order: '0', color: '#22c55e' });
                      await loadStages();
                    })
                  }
                >
                  Add stage
                </Button>
              </div>
            </CardContent>
          </Card>
          {stages.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No custom stages in this workspace yet.
            </p>
          ) : (
            <ul className="space-y-2">
              {stages.map((stage) => (
                <li key={stage.id}>
                  <Card>
                    <CardContent className="flex flex-wrap items-center gap-2 pt-4">
                      <span
                        aria-hidden
                        className="inline-block h-3 w-3 rounded-full"
                        style={{ backgroundColor: stage.color ?? '#94a3b8' }}
                      />
                      <span className="text-sm font-medium">{stage.name}</span>
                      <Badge variant="outline" className="text-xs">order {stage.order}</Badge>
                      <div className="ml-auto flex gap-1">
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => assignStage(stage.id, stage.name)}>
                          Assign to lead
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              await callJson(`/api/crm/stages/${stage.id}`, { method: 'DELETE' });
                              await loadStages();
                            })
                          }
                        >
                          Delete
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
