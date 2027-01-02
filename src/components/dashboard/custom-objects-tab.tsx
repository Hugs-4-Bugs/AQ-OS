'use client';

// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Custom Objects Tab (NEW-11)
//
// Admin-defined enterprise objects: an objects list with a create
// form, per-object field management, and a filterable records browser.
// DDL (create object / add / remove field) requires workspace owner or
// admin — non-admins get honest "requires owner/admin" notices instead
// of hidden functionality. Records are readable by the whole workspace
// (read-all by design); members write only their own records and the
// server rejects cross-member writes with surfaced errors. Every
// guarded action surfaces the server's honest explanation rather than
// silently failing.
// ═══════════════════════════════════════════════════════════════════

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { ALLOWED_OPS_BY_TYPE, type RecordFilterOp } from '@/lib/custom-objects/query';

// ── Types (server contract) ─────────────────────────────────────────

interface ObjectSummary {
  id: string;
  apiName: string;
  label: string;
  labelPlural: string;
  primaryField: string | null;
  isActive: boolean;
  fieldCount: number;
  recordCount: number;
}

interface FieldDef {
  id: string;
  apiName: string;
  label: string;
  fieldType: string;
  options: string;
  isRequired: boolean;
  validation: string;
}

interface RecordRow {
  id: string;
  dataValues: Record<string, unknown>;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

type Role = 'owner' | 'admin' | 'member' | 'viewer' | null;

const FIELD_TYPES = ['text', 'number', 'date', 'boolean', 'select', 'multiselect', 'email', 'url'] as const;

interface FieldRowDraft {
  apiName: string;
  label: string;
  fieldType: string;
  options: string;
  isRequired: boolean;
}

function parseOptions(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.filter((o) => typeof o === 'string') : [];
  } catch {
    return [];
  }
}

function fieldInputType(fieldType: string): string {
  switch (fieldType) {
    case 'number': return 'number';
    case 'date': return 'date';
    case 'email': return 'email';
    case 'url': return 'url';
    default: return 'text';
  }
}

// ── Component ───────────────────────────────────────────────────────

export default function CustomObjectsTab() {
  const [objects, setObjects] = useState<ObjectSummary[]>([]);
  const [role, setRole] = useState<Role>(null);
  const [scope, setScope] = useState<'workspace' | 'personal' | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);

  const canManage = role === 'owner' || role === 'admin';
  const canWriteRecords = role === 'owner' || role === 'admin' || role === 'member';

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/custom-objects');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load custom objects.');
      setObjects(data.objects ?? []);
      setRole(data.actorRole ?? null);
      setScope(data.scope ?? null);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load custom objects.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const call = async (
    url: string,
    method: string,
    body?: unknown,
    successMessage?: string
  ): Promise<boolean> => {
    setBusy(true);
    try {
      const res = await fetch(url, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Request failed.');
      setNotice(successMessage ?? null);
      setError(null);
      await load();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed.');
      setNotice(null);
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return <p className="text-sm text-muted-foreground">Loading custom objects…</p>;
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Custom Objects</CardTitle>
          <p className="text-xs text-muted-foreground">
            Admin-defined objects with validated fields (text, number, date, boolean, select,
            multiselect, email, url). Object definitions are shared across the workspace; every
            workspace member can read records, and members write their own records. Object
            apiNames are immutable, and deletes are guarded — an object with records is archived,
            never silently destroyed.
          </p>
          {role && (
            <p className="text-xs text-muted-foreground">
              Your role: <Badge variant="outline" className="mr-1">{role}</Badge>
              {scope === 'personal' ? 'personal workspace (you are the owner)' : 'workspace-shared definitions'}
            </p>
          )}
        </CardHeader>
      </Card>

      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      {notice && <p className="text-sm text-emerald-600 dark:text-emerald-400">{notice}</p>}

      <ObjectsListSection
        objects={objects}
        canManage={canManage}
        busy={busy}
        onSelect={(id) => setSelectedId(id === selectedId ? null : id)}
        selectedId={selectedId}
        call={call}
      />

      {selectedId && (
        <ObjectDetailSection
          objectId={selectedId}
          canManage={canManage}
          canWriteRecords={canWriteRecords}
          busy={busy}
          call={call}
          refreshObjects={load}
        />
      )}
    </div>
  );
}

// ── Objects list + create form ──────────────────────────────────────

function ObjectsListSection(props: {
  objects: ObjectSummary[];
  canManage: boolean;
  busy: boolean;
  selectedId: string | null;
  onSelect: (id: string) => void;
  call: (url: string, method: string, body?: unknown, successMessage?: string) => Promise<boolean>;
}) {
  const { objects, canManage, busy, selectedId, onSelect, call } = props;
  const [showCreate, setShowCreate] = useState(false);
  const [label, setLabel] = useState('');
  const [labelPlural, setLabelPlural] = useState('');
  const [fields, setFields] = useState<FieldRowDraft[]>([
    { apiName: 'name', label: 'Name', fieldType: 'text', options: '', isRequired: true },
  ]);

  const updateRow = (index: number, patch: Partial<FieldRowDraft>) => {
    setFields((rows) => rows.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  };

  const submit = async () => {
    const payload = {
      label: label.trim(),
      labelPlural: labelPlural.trim() || label.trim() + 's',
      fields: fields.map((f) => ({
        apiName: f.apiName.trim(),
        label: f.label.trim(),
        fieldType: f.fieldType,
        isRequired: f.isRequired,
        ...(f.fieldType === 'select' || f.fieldType === 'multiselect'
          ? { options: f.options.split(',').map((o) => o.trim()).filter(Boolean) }
          : {}),
      })),
    };
    const ok = await call('/api/custom-objects', 'POST', payload, 'Object created.');
    if (ok) {
      setLabel('');
      setLabelPlural('');
      setFields([{ apiName: 'name', label: 'Name', fieldType: 'text', options: '', isRequired: true }]);
      setShowCreate(false);
    }
  };

  return (
    <>
      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-base">Objects ({objects.length})</CardTitle>
            {canManage ? (
              <Button
                size="sm"
                className="ml-auto"
                disabled={busy}
                onClick={() => setShowCreate((v) => !v)}
              >
                {showCreate ? 'Cancel' : 'New object'}
              </Button>
            ) : (
              <span className="ml-auto text-xs text-muted-foreground">
                Creating objects and managing fields requires workspace owner or admin.
              </span>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {objects.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No custom objects yet.{' '}
              {canManage
                ? 'Create one to model anything the core CRM does not cover (e.g. job postings, assets, subscriptions).'
                : 'Ask a workspace owner or admin to create one.'}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">Label</th>
                    <th className="py-2 pr-3 font-medium">apiName</th>
                    <th className="py-2 pr-3 font-medium">Status</th>
                    <th className="py-2 pr-3 font-medium">Fields</th>
                    <th className="py-2 pr-3 font-medium">Records</th>
                    <th className="py-2 font-medium" />
                  </tr>
                </thead>
                <tbody>
                  {objects.map((o) => (
                    <tr key={o.id} className="border-b last:border-0">
                      <td className="py-2 pr-3 font-medium">{o.label}</td>
                      <td className="py-2 pr-3 font-mono text-xs">{o.apiName}</td>
                      <td className="py-2 pr-3">
                        {o.isActive ? (
                          <Badge className="bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">active</Badge>
                        ) : (
                          <Badge variant="outline">archived</Badge>
                        )}
                      </td>
                      <td className="py-2 pr-3">{o.fieldCount}</td>
                      <td className="py-2 pr-3">{o.recordCount}</td>
                      <td className="py-2 text-right">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => onSelect(o.id)}
                        >
                          {selectedId === o.id ? 'Close' : 'Open'}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {canManage && showCreate && (
            <div className="space-y-3 rounded-md border p-3">
              <div className="flex flex-wrap gap-2">
                <Input
                  aria-label="Object label (singular)"
                  className="h-8 w-48"
                  placeholder="Label (e.g. Job Posting)"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                />
                <Input
                  aria-label="Object label (plural)"
                  className="h-8 w-48"
                  placeholder="Label plural (e.g. Job Postings)"
                  value={labelPlural}
                  onChange={(e) => setLabelPlural(e.target.value)}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                apiName is derived from the plural label (or set later by editing is not possible —
                it is immutable once created) and must not collide with core models (leads,
                companies, deals, tasks, users, meetings).
              </p>
              <div className="space-y-2">
                {fields.map((row, index) => (
                  <div key={index} className="flex flex-wrap items-center gap-2">
                    <Input
                      aria-label={`Field ${index + 1} apiName`}
                      className="h-8 w-36"
                      placeholder="field_api_name"
                      value={row.apiName}
                      onChange={(e) => updateRow(index, { apiName: e.target.value })}
                    />
                    <Input
                      aria-label={`Field ${index + 1} label`}
                      className="h-8 w-36"
                      placeholder="Label"
                      value={row.label}
                      onChange={(e) => updateRow(index, { label: e.target.value })}
                    />
                    <select
                      aria-label={`Field ${index + 1} type`}
                      className="h-8 rounded-md border bg-background text-sm"
                      value={row.fieldType}
                      onChange={(e) => updateRow(index, { fieldType: e.target.value })}
                    >
                      {FIELD_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                    </select>
                    {(row.fieldType === 'select' || row.fieldType === 'multiselect') && (
                      <Input
                        aria-label={`Field ${index + 1} options (comma-separated)`}
                        className="h-8 w-56"
                        placeholder="options, comma, separated"
                        value={row.options}
                        onChange={(e) => updateRow(index, { options: e.target.value })}
                      />
                    )}
                    <label className="flex items-center gap-1 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={row.isRequired}
                        onChange={(e) => updateRow(index, { isRequired: e.target.checked })}
                      />
                      required
                    </label>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={fields.length <= 1}
                      onClick={() => setFields((rows) => rows.filter((_, i) => i !== index))}
                    >
                      Remove
                    </Button>
                  </div>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || fields.length >= 50}
                  onClick={() =>
                    setFields((rows) => [...rows, { apiName: '', label: '', fieldType: 'text', options: '', isRequired: false }])
                  }
                >
                  Add field
                </Button>
                <Button
                  size="sm"
                  disabled={busy || !label.trim() || fields.some((f) => !f.apiName.trim() || !f.label.trim())}
                  onClick={() => void submit()}
                >
                  Create object
                </Button>
                <span className="text-xs text-muted-foreground">
                  1-50 fields; select/multiselect need at least one option each.
                </span>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </>
  );
}

// ── Object detail: fields management + records browser ───────────────

function ObjectDetailSection(props: {
  objectId: string;
  canManage: boolean;
  canWriteRecords: boolean;
  busy: boolean;
  call: (url: string, method: string, body?: unknown, successMessage?: string) => Promise<boolean>;
  refreshObjects: () => Promise<void>;
}) {
  const { objectId, canManage, canWriteRecords, busy, call, refreshObjects } = props;
  const [detail, setDetail] = useState<{
    object: ObjectSummary;
    fields: FieldDef[];
    recordCount: number;
  } | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [newField, setNewField] = useState<FieldRowDraft>({
    apiName: '', label: '', fieldType: 'text', options: '', isRequired: false,
  });

  const loadDetail = useCallback(async () => {
    try {
      const res = await fetch(`/api/custom-objects/${objectId}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load object.');
      setDetail({ object: data.object, fields: data.fields ?? [], recordCount: data.recordCount ?? 0 });
      setDetailError(null);
    } catch (e) {
      setDetailError(e instanceof Error ? e.message : 'Failed to load object.');
    }
  }, [objectId]);

  useEffect(() => { void loadDetail(); }, [loadDetail]);

  const addField = async () => {
    const payload = {
      apiName: newField.apiName.trim(),
      label: newField.label.trim(),
      fieldType: newField.fieldType,
      isRequired: newField.isRequired,
      ...(newField.fieldType === 'select' || newField.fieldType === 'multiselect'
        ? { options: newField.options.split(',').map((o) => o.trim()).filter(Boolean) }
        : {}),
    };
    const ok = await call(`/api/custom-objects/${objectId}/fields`, 'POST', payload, 'Field added.');
    if (ok) {
      setNewField({ apiName: '', label: '', fieldType: 'text', options: '', isRequired: false });
      await loadDetail();
      await refreshObjects();
    }
  };

  const removeField = async (fieldId: string, apiName: string) => {
    const ok = await call(`/api/custom-objects/${objectId}/fields/${fieldId}`, 'DELETE');
    if (ok) {
      await loadDetail();
      await refreshObjects();
    }
    void apiName;
  };

  const archiveObject = async () => {
    const ok = await call(`/api/custom-objects/${objectId}?force=true`, 'DELETE', undefined, 'Object archived.');
    if (ok) await refreshObjects();
  };

  if (detailError) return <p role="alert" className="text-sm text-red-500">{detailError}</p>;
  if (!detail) return <p className="text-sm text-muted-foreground">Loading object…</p>;

  const objectApiName = detail.object.apiName;

  return (
    <>
      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-base">
              {detail.object.label} <span className="font-mono text-xs text-muted-foreground">({objectApiName})</span>
            </CardTitle>
            <span className="text-xs text-muted-foreground">
              {detail.recordCount} record(s) · {detail.fields.length} field(s)
            </span>
            {canManage && detail.object.isActive && (
              <Button size="sm" variant="outline" className="ml-auto" disabled={busy} onClick={() => void archiveObject()}>
                Archive object
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {detail.fields.length === 0 ? (
            <p className="text-sm text-muted-foreground">This object has no fields.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">apiName</th>
                    <th className="py-2 pr-3 font-medium">Label</th>
                    <th className="py-2 pr-3 font-medium">Type</th>
                    <th className="py-2 pr-3 font-medium">Required</th>
                    <th className="py-2 pr-3 font-medium">Options</th>
                    <th className="py-2 font-medium" />
                  </tr>
                </thead>
                <tbody>
                  {detail.fields.map((f) => (
                    <tr key={f.id} className="border-b last:border-0">
                      <td className="py-2 pr-3 font-mono text-xs">
                        {f.apiName}
                        {detail.object.primaryField === f.apiName && (
                          <span className="ml-1 text-muted-foreground">(primary)</span>
                        )}
                      </td>
                      <td className="py-2 pr-3">{f.label}</td>
                      <td className="py-2 pr-3">{f.fieldType}</td>
                      <td className="py-2 pr-3">{f.isRequired ? 'yes' : 'no'}</td>
                      <td className="py-2 pr-3 text-xs text-muted-foreground">
                        {parseOptions(f.options).join(', ') || '—'}
                      </td>
                      <td className="py-2 text-right">
                        {canManage && (
                          <Button size="sm" variant="outline" disabled={busy} onClick={() => void removeField(f.id, f.apiName)}>
                            Remove
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {!canManage && (
            <p className="text-xs text-muted-foreground">
              Adding or removing fields requires workspace owner or admin.
            </p>
          )}
          {canManage && (
            <div className="space-y-2 rounded-md border p-3">
              <p className="text-sm font-medium">Add field</p>
              <p className="text-xs text-muted-foreground">
                A required field cannot be added once this object has records — the server rejects
                it honestly (make it optional, or export/migrate records first). Removing a field
                is blocked while any record still holds a value for it.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  aria-label="New field apiName"
                  className="h-8 w-36"
                  placeholder="field_api_name"
                  value={newField.apiName}
                  onChange={(e) => setNewField((f) => ({ ...f, apiName: e.target.value }))}
                />
                <Input
                  aria-label="New field label"
                  className="h-8 w-36"
                  placeholder="Label"
                  value={newField.label}
                  onChange={(e) => setNewField((f) => ({ ...f, label: e.target.value }))}
                />
                <select
                  aria-label="New field type"
                  className="h-8 rounded-md border bg-background text-sm"
                  value={newField.fieldType}
                  onChange={(e) => setNewField((f) => ({ ...f, fieldType: e.target.value }))}
                >
                  {FIELD_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
                {(newField.fieldType === 'select' || newField.fieldType === 'multiselect') && (
                  <Input
                    aria-label="New field options (comma-separated)"
                    className="h-8 w-56"
                    placeholder="options, comma, separated"
                    value={newField.options}
                    onChange={(e) => setNewField((f) => ({ ...f, options: e.target.value }))}
                  />
                )}
                <label className="flex items-center gap-1 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={newField.isRequired}
                    onChange={(e) => setNewField((f) => ({ ...f, isRequired: e.target.checked }))}
                  />
                  required
                </label>
                <Button
                  size="sm"
                  disabled={busy || !newField.apiName.trim() || !newField.label.trim()}
                  onClick={() => void addField()}
                >
                  Add field
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <RecordsBrowser
        objectId={objectId}
        fields={detail.fields}
        primaryField={detail.object.primaryField}
        canWriteRecords={canWriteRecords}
        busy={busy}
        call={call}
        onChanged={loadDetail}
      />
    </>
  );
}

// ── Records browser ─────────────────────────────────────────────────

function RecordsBrowser(props: {
  objectId: string;
  fields: FieldDef[];
  primaryField: string | null;
  canWriteRecords: boolean;
  busy: boolean;
  call: (url: string, method: string, body?: unknown, successMessage?: string) => Promise<boolean>;
  onChanged: () => Promise<void>;
}) {
  const { objectId, fields, primaryField, canWriteRecords, busy, call, onChanged } = props;
  const [records, setRecords] = useState<RecordRow[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [limit, setLimit] = useState(20);
  const [sortBy, setSortBy] = useState('createdAt');
  const [sortDir, setSortDir] = useState('desc');
  const [filters, setFilters] = useState<{ field: string; op: RecordFilterOp; value: string }[]>([]);
  const [loadingRecords, setLoadingRecords] = useState(true);
  const [recordsError, setRecordsError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<RecordRow | null>(null);
  const [formValues, setFormValues] = useState<Record<string, string>>({});

  const loadRecords = useCallback(async () => {
    setLoadingRecords(true);
    try {
      const params = new URLSearchParams({
        offset: String(offset),
        limit: String(limit),
        sortBy,
        sortDir,
      });
      const structured = filters
        .filter((f) => f.field)
        .map((f) => {
          const field = fields.find((fd) => fd.apiName === f.field);
          let value: unknown = f.value;
          if (field?.fieldType === 'number' && f.value.trim() !== '') value = Number(f.value);
          if (field?.fieldType === 'multiselect') value = f.value.split(',').map((v) => v.trim()).filter(Boolean);
          return { field: f.field, op: f.op, value };
        });
      if (structured.length > 0) params.set('filters', JSON.stringify(structured));
      const res = await fetch(`/api/custom-objects/${objectId}/records?${params.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load records.');
      setRecords(data.records ?? []);
      setTotal(data.total ?? 0);
      setRecordsError(null);
    } catch (e) {
      setRecordsError(e instanceof Error ? e.message : 'Failed to load records.');
    } finally {
      setLoadingRecords(false);
    }
  }, [objectId, offset, limit, sortBy, sortDir, filters, fields]);

  useEffect(() => { void loadRecords(); }, [loadRecords]);

  const openCreate = () => {
    setEditing(null);
    setFormValues({});
    setShowForm(true);
  };

  const openEdit = (record: RecordRow) => {
    setEditing(record);
    const values: Record<string, string> = {};
    for (const field of fields) {
      const value = record.dataValues[field.apiName];
      if (value === undefined || value === null) continue;
      values[field.apiName] = Array.isArray(value) ? value.join(', ') : String(value);
    }
    setFormValues(values);
    setShowForm(true);
  };

  const buildPayload = () => {
    const dataValues: Record<string, unknown> = {};
    for (const field of fields) {
      const raw = formValues[field.apiName];
      if (raw === undefined || raw.trim() === '') continue;
      if (field.fieldType === 'number') dataValues[field.apiName] = Number(raw);
      else if (field.fieldType === 'boolean') dataValues[field.apiName] = raw === 'true';
      else if (field.fieldType === 'multiselect')
        dataValues[field.apiName] = raw.split(',').map((v) => v.trim()).filter(Boolean);
      else dataValues[field.apiName] = raw.trim();
    }
    return { dataValues };
  };

  const submitRecord = async () => {
    const payload = buildPayload();
    const ok = editing
      ? await call(
          `/api/custom-objects/${objectId}/records/${editing.id}`,
          'PATCH',
          payload,
          'Record updated.'
        )
      : await call(`/api/custom-objects/${objectId}/records`, 'POST', payload, 'Record created.');
    if (ok) {
      setShowForm(false);
      setEditing(null);
      await loadRecords();
      await onChanged();
    }
  };

  const deleteRecordRow = async (record: RecordRow) => {
    const ok = await call(
      `/api/custom-objects/${objectId}/records/${record.id}`,
      'DELETE',
      undefined,
      'Record deleted.'
    );
    if (ok) {
      await loadRecords();
      await onChanged();
    }
  };

  const displayFields = useMemo(() => {
    const primary = fields.find((f) => f.apiName === primaryField);
    const rest = fields.filter((f) => f.apiName !== primaryField);
    return [primary, ...rest.slice(0, 4)].filter(Boolean) as FieldDef[];
  }, [fields, primaryField]);

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-base">Records ({total})</CardTitle>
          <span className="text-xs text-muted-foreground">
            Readable by the whole workspace. Members write only their own records.
          </span>
          {canWriteRecords ? (
            <Button size="sm" className="ml-auto" disabled={busy} onClick={openCreate}>
              New record
            </Button>
          ) : (
            <span className="ml-auto text-xs text-muted-foreground">
              Viewers have read-only access.
            </span>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {/* Filter builder */}
        <div className="space-y-2 rounded-md border p-3">
          <p className="text-sm font-medium">Filters</p>
          {filters.length === 0 && (
            <p className="text-xs text-muted-foreground">No filters — showing all records (paginated).</p>
          )}
          {filters.map((row, index) => {
            const field = fields.find((f) => f.apiName === row.field);
            const ops = (field ? ALLOWED_OPS_BY_TYPE[field.fieldType] : []) ?? [];
            return (
              <div key={index} className="flex flex-wrap items-center gap-2">
                <select
                  aria-label={`Filter ${index + 1} field`}
                  className="h-8 rounded-md border bg-background text-sm"
                  value={row.field}
                  onChange={(e) => {
                    const nextField = e.target.value;
                    const nextType = fields.find((f) => f.apiName === nextField)?.fieldType;
                    const nextOp = (ALLOWED_OPS_BY_TYPE[nextType ?? '']?.[0] ?? 'eq') as RecordFilterOp;
                    setFilters((rows) =>
                      rows.map((r, i) => (i === index ? { ...r, field: nextField, op: nextOp } : r))
                    );
                  }}
                >
                  <option value="">select field…</option>
                  {fields.map((f) => <option key={f.apiName} value={f.apiName}>{f.label} ({f.apiName})</option>)}
                </select>
                <select
                  aria-label={`Filter ${index + 1} operator`}
                  className="h-8 rounded-md border bg-background text-sm"
                  value={row.op}
                  disabled={!field}
                  onChange={(e) =>
                    setFilters((rows) => rows.map((r, i) => (i === index ? { ...r, op: e.target.value as RecordFilterOp } : r)))
                  }
                >
                  {ops.map((op) => <option key={op} value={op}>{op}</option>)}
                </select>
                {field?.fieldType === 'boolean' ? (
                  <select
                    aria-label={`Filter ${index + 1} value`}
                    className="h-8 rounded-md border bg-background text-sm"
                    value={row.value}
                    onChange={(e) => setFilters((rows) => rows.map((r, i) => (i === index ? { ...r, value: e.target.value } : r)))}
                  >
                    <option value="">—</option>
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                ) : field?.fieldType === 'select' ? (
                  <select
                    aria-label={`Filter ${index + 1} value`}
                    className="h-8 rounded-md border bg-background text-sm"
                    value={row.value}
                    onChange={(e) => setFilters((rows) => rows.map((r, i) => (i === index ? { ...r, value: e.target.value } : r)))}
                  >
                    <option value="">—</option>
                    {parseOptions(field.options).map((o) => <option key={o} value={o}>{o}</option>)}
                  </select>
                ) : (
                  <Input
                    aria-label={`Filter ${index + 1} value`}
                    className="h-8 w-40"
                    type={field ? fieldInputType(field.fieldType) : 'text'}
                    placeholder={field?.fieldType === 'multiselect' ? 'value, or, values' : 'value'}
                    value={row.value}
                    onChange={(e) => setFilters((rows) => rows.map((r, i) => (i === index ? { ...r, value: e.target.value } : r)))}
                  />
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setFilters((rows) => rows.filter((_, i) => i !== index))}
                >
                  Remove
                </Button>
              </div>
            );
          })}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy || fields.length === 0 || filters.length >= 10}
              onClick={() =>
                setFilters((rows) => [...rows, { field: fields[0]?.apiName ?? '', op: 'eq', value: '' }])
              }
            >
              Add filter
            </Button>
            {filters.length > 0 && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setFilters([])}>
                Clear filters
              </Button>
            )}
            <span className="text-xs text-muted-foreground">
              Operators are type-aware; filtered browsing scans at most 10,000 records in memory.
            </span>
          </div>
        </div>

        {recordsError && <p role="alert" className="text-sm text-red-500">{recordsError}</p>}
        {loadingRecords ? (
          <p className="text-sm text-muted-foreground">Loading records…</p>
        ) : records.length === 0 ? (
          <p className="text-sm text-muted-foreground">No records match. {canWriteRecords ? 'Create one to get started.' : ''}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  {displayFields.map((f) => (
                    <th key={f.apiName} className="py-2 pr-3 font-medium">{f.label}</th>
                  ))}
                  <th className="py-2 pr-3 font-medium">Created by</th>
                  <th className="py-2 pr-3 font-medium">Updated</th>
                  <th className="py-2 font-medium" />
                </tr>
              </thead>
              <tbody>
                {records.map((record) => (
                  <tr key={record.id} className="border-b last:border-0">
                    {displayFields.map((f) => (
                      <td key={f.apiName} className="py-2 pr-3">
                        {Array.isArray(record.dataValues[f.apiName])
                          ? (record.dataValues[f.apiName] as unknown[]).join(', ')
                          : String(record.dataValues[f.apiName] ?? '—')}
                      </td>
                    ))}
                    <td className="py-2 pr-3 text-xs text-muted-foreground">{record.createdBy ?? '—'}</td>
                    <td className="py-2 pr-3 text-xs text-muted-foreground">
                      {new Date(record.updatedAt).toLocaleDateString()}
                    </td>
                    <td className="py-2 text-right">
                      {canWriteRecords && (
                        <span className="inline-flex gap-1">
                          <Button size="sm" variant="outline" disabled={busy} onClick={() => openEdit(record)}>
                            Edit
                          </Button>
                          <Button size="sm" variant="outline" disabled={busy} onClick={() => void deleteRecordRow(record)}>
                            Delete
                          </Button>
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination + sorting */}
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Button size="sm" variant="outline" disabled={busy || offset === 0} onClick={() => setOffset(Math.max(0, offset - limit))}>
            Previous
          </Button>
          <span>
            {total === 0 ? 0 : offset + 1}-{Math.min(offset + limit, total)} of {total}
          </span>
          <Button size="sm" variant="outline" disabled={busy || offset + limit >= total} onClick={() => setOffset(offset + limit)}>
            Next
          </Button>
          <select
            aria-label="Page size"
            className="ml-2 h-8 rounded-md border bg-background text-sm"
            value={String(limit)}
            onChange={(e) => { setLimit(Number(e.target.value)); setOffset(0); }}
          >
            {[10, 20, 50, 100].map((n) => <option key={n} value={n}>{n} / page</option>)}
          </select>
          <select
            aria-label="Sort by"
            className="h-8 rounded-md border bg-background text-sm"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value)}
          >
            <option value="createdAt">sort: created</option>
            <option value="updatedAt">sort: updated</option>
          </select>
          <select
            aria-label="Sort direction"
            className="h-8 rounded-md border bg-background text-sm"
            value={sortDir}
            onChange={(e) => setSortDir(e.target.value)}
          >
            <option value="desc">newest first</option>
            <option value="asc">oldest first</option>
          </select>
        </div>

        {/* Create / edit form */}
        {showForm && (
          <div className="space-y-3 rounded-md border p-3">
            <p className="text-sm font-medium">{editing ? 'Edit record' : 'New record'}</p>
            <div className="grid gap-2 sm:grid-cols-2">
              {fields.map((field) => {
                const value = formValues[field.apiName] ?? '';
                const setValue = (v: string) =>
                  setFormValues((values) => ({ ...values, [field.apiName]: v }));
                if (field.fieldType === 'boolean') {
                  return (
                    <label key={field.apiName} className="flex items-center gap-2 text-sm">
                      <span>{field.label}{field.isRequired ? ' *' : ''}</span>
                      <select
                        aria-label={field.label}
                        className="h-8 rounded-md border bg-background text-sm"
                        value={value}
                        onChange={(e) => setValue(e.target.value)}
                      >
                        <option value="">—</option>
                        <option value="true">true</option>
                        <option value="false">false</option>
                      </select>
                    </label>
                  );
                }
                if (field.fieldType === 'select') {
                  return (
                    <label key={field.apiName} className="flex flex-col gap-1 text-sm">
                      <span>{field.label}{field.isRequired ? ' *' : ''}</span>
                      <select
                        aria-label={field.label}
                        className="h-8 rounded-md border bg-background text-sm"
                        value={value}
                        onChange={(e) => setValue(e.target.value)}
                      >
                        <option value="">—</option>
                        {parseOptions(field.options).map((o) => <option key={o} value={o}>{o}</option>)}
                      </select>
                    </label>
                  );
                }
                if (field.fieldType === 'multiselect') {
                  return (
                    <div key={field.apiName} className="flex flex-col gap-1 text-sm">
                      <span>{field.label}{field.isRequired ? ' *' : ''}</span>
                      <div className="flex flex-wrap gap-2">
                        {parseOptions(field.options).map((option) => {
                          const selected = value.split(',').map((v) => v.trim()).includes(option);
                          return (
                            <label key={option} className="flex items-center gap-1 text-xs">
                              <input
                                type="checkbox"
                                checked={selected}
                                onChange={(e) => {
                                  const current = value.split(',').map((v) => v.trim()).filter(Boolean);
                                  const next = e.target.checked
                                    ? [...current, option]
                                    : current.filter((v) => v !== option);
                                  setValue(next.join(', '));
                                }}
                              />
                              {option}
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  );
                }
                return (
                  <label key={field.apiName} className="flex flex-col gap-1 text-sm">
                    <span>{field.label}{field.isRequired ? ' *' : ''}</span>
                    <Input
                      aria-label={field.label}
                      className="h-8"
                      type={fieldInputType(field.fieldType)}
                      value={value}
                      onChange={(e) => setValue(e.target.value)}
                    />
                  </label>
                );
              })}
            </div>
            <p className="text-xs text-muted-foreground">
              Values are validated on the server per field type and rules; errors are shown above
              if something fails. Required fields are marked with *.
            </p>
            <div className="flex gap-2">
              <Button size="sm" disabled={busy} onClick={() => void submitRecord()}>
                {editing ? 'Save record' : 'Create record'}
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => { setShowForm(false); setEditing(null); }}>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
