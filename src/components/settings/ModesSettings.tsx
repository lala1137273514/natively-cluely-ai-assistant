/**
 * ModesSettings — LOCAL build of the Modes manager.
 *
 * The shipped implementation lives in the private premium/ submodule, which is
 * absent from a source-available checkout, so the old file re-exported a
 * NullComponent and the "模式" button opened a blank card. This is a complete
 * local replacement built only on the PUBLIC ModesManager API
 * (electron/services/ModesManager.ts + the modes:* IPC bridge).
 *
 * Scope (deliberately a SIMPLIFIED manager):
 *   - list every mode, see which is active
 *   - create a custom mode on the FREE 'general' template
 *   - edit its name + Real-time prompt (customContext)
 *   - set / clear the active mode, delete a custom mode
 *
 * Pro-template modes (Sales, Recruiting, Technical Interview, …) are listed
 * read-only with a Pro badge: activating/editing them still requires a licence
 * or trial, which the backend enforces (we do NOT bypass that). Reference-file
 * upload and note-section editing stay Pro too and are out of this panel.
 *
 * Why 'general': ModesManager.modeNeedsPro() charges only non-general
 * templates, and isCustomMode() is exactly "general template + a non-General
 * name" — so a general-based custom mode is the free, fully-supported path.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
    Check,
    Loader2,
    Plus,
    Sparkles,
    Trash2,
    X,
    LayoutGrid,
    Lock,
    Paperclip,
} from 'lucide-react';
import { useT } from '../../i18n';

// ─── Types (mirror electron/services/ModesManager.ts) ──────────────────────────
interface Mode {
    id: string;
    name: string;
    templateType: string;
    customContext: string;
    isActive: boolean;
    createdAt: string;
    isBuiltin: boolean;
}

interface Draft {
    id: string | null;      // null => creating a new mode
    name: string;
    customContext: string;
}

interface ReferenceFile {
    id: string;
    fileName: string;
    content?: string;
}

const EMPTY_DRAFT: Draft = { id: null, name: '', customContext: '' };
const PROMPT_MAX = 8000; // matches the Modes editor's own maxLength.

const api = () => (window as any).electronAPI;

const ModesSettings: React.FC<{
    onClose?: () => void;
    isPremium?: boolean;
    isLoaded?: boolean;
    isTrialActive?: boolean;
    onOpenNativelyAPI?: () => void;
}> = ({ onClose, isPremium = false, isTrialActive = false, onOpenNativelyAPI }) => {
    const t = useT();
    const hasPro = isPremium || isTrialActive;

    const [modes, setModes] = useState<Mode[]>([]);
    const [activeId, setActiveId] = useState<string | null>(null);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
    const [loaded, setLoaded] = useState(false);
    const [saving, setSaving] = useState(false);
    const [busyId, setBusyId] = useState<string | null>(null);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [confirmDelete, setConfirmDelete] = useState(false);
    const [referenceFiles, setReferenceFiles] = useState<ReferenceFile[]>([]);
    const [uploading, setUploading] = useState(false);
    const nameRef = useRef<HTMLInputElement>(null);

    const isProTemplate = (m: Mode) => m.templateType !== 'general';
    const selected = useMemo(
        () => modes.find((m) => m.id === selectedId) ?? null,
        [modes, selectedId],
    );
    const selectedLocked = !!selected && isProTemplate(selected) && !hasPro;

    // ── Load ──────────────────────────────────────────────────────────────────
    const load = useCallback(async (keepSelection = true) => {
        try {
            const list: Mode[] = (await api()?.modesGetAll?.()) ?? [];
            const active: Mode | null = (await api()?.modesGetActive?.()) ?? null;
            setModes(list);
            setActiveId(active?.id ?? null);
            if (!keepSelection) {
                const first = list.find((m) => !isProTemplate(m)) ?? list[0] ?? null;
                setSelectedId(first?.id ?? null);
                if (first) setDraft({ id: first.id, name: first.name, customContext: first.customContext ?? '' });
            } else if (selectedId && !list.some((m) => m.id === selectedId)) {
                setSelectedId(null);
                setDraft(EMPTY_DRAFT);
            }
        } catch (e: any) {
            setError(String(e?.message || e));
        } finally {
            setLoaded(true);
        }
    }, [selectedId]);

    useEffect(() => { void load(false); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

    const loadReferenceFiles = useCallback(async (modeId: string) => {
        try {
            const files = (await api()?.modesGetReferenceFiles?.(modeId)) ?? [];
            setReferenceFiles(files.map((f: any) => ({ id: f.id, fileName: f.fileName })));
        } catch { setReferenceFiles([]); }
    }, []);

    useEffect(() => {
        if (!selectedId) { setReferenceFiles([]); return; }
        void loadReferenceFiles(selectedId);
    }, [selectedId, loadReferenceFiles]);

    const uploadReference = async () => {
        if (!selected) return;
        setUploading(true); setError(''); setNotice('');
        try {
            const res = await api()?.modesUploadReferenceFile?.(selected.id);
            if (res?.success === false) { setError(res?.message || res?.error || '上传失败'); return; }
            if (res?.cancelled) return;
            setNotice(res?.file?.fileName ? `已挂载「${res.file.fileName}」。` : '参考文件已挂载。');
            await loadReferenceFiles(selected.id);
        } catch (e: any) {
            setError(String(e?.message || e));
        } finally {
            setUploading(false);
        }
    };

    // ── Selection ───────────────────────────────────────────────────────────────
    const select = (m: Mode) => {
        setSelectedId(m.id);
        setDraft({ id: m.id, name: m.name, customContext: m.customContext ?? '' });
        setError(''); setNotice(''); setConfirmDelete(false);
    };

    const startCreate = () => {
        setSelectedId(null);
        setDraft({ ...EMPTY_DRAFT });
        setError(''); setNotice(''); setConfirmDelete(false);
        setTimeout(() => nameRef.current?.focus(), 60);
    };

    // ── Save (create or update) ──────────────────────────────────────────────────
    const save = async () => {
        const name = draft.name.trim();
        if (!name) { setError('给这个模式起个名字。'); return; }
        setSaving(true); setError(''); setNotice('');
        try {
            let id = draft.id;
            if (!id) {
                const res = await api()?.modesCreate?.({ name, templateType: 'general' });
                if (res?.success === false) { setError(res?.message || res?.error || '创建失败'); return; }
                id = res?.mode?.id;
                if (!id) { setError('创建失败：没有拿到新模式 ID'); return; }
            }
            const upd = await api()?.modesUpdate?.(id, { name, customContext: draft.customContext });
            if (upd?.success === false) { setError(upd?.message || upd?.error || '保存失败'); return; }
            setNotice(draft.id ? '已保存。' : '已创建。');
            setDraft({ id, name, customContext: draft.customContext });
            setSelectedId(id);
            await load();
        } catch (e: any) {
            setError(String(e?.message || e));
        } finally {
            setSaving(false);
        }
    };

    // ── Activate / deactivate ─────────────────────────────────────────────────────
    const toggleActive = async (m: Mode) => {
        setBusyId(m.id); setError(''); setNotice('');
        try {
            const next = activeId === m.id ? null : m.id;
            const res = await api()?.modesSetActive?.(next);
            if (res?.success === false) { setError(res?.message || res?.error || '切换失败'); return; }
            setActiveId(next);
            setNotice(next ? `已启用「${m.name}」。` : '已停用当前模式。');
            await load();
        } catch (e: any) {
            setError(String(e?.message || e));
        } finally {
            setBusyId(null);
        }
    };

    // ── Delete ────────────────────────────────────────────────────────────────────
    const doDelete = async () => {
        if (!selected) return;
        setBusyId(selected.id); setError('');
        try {
            const res = await api()?.modesDelete?.(selected.id);
            if (res?.success === false) { setError(res?.message || res?.error || '删除失败'); return; }
            setConfirmDelete(false);
            setSelectedId(null);
            setDraft(EMPTY_DRAFT);
            await load(false);
        } catch (e: any) {
            setError(String(e?.message || e));
        } finally {
            setBusyId(null);
        }
    };

    const dirty = selected
        ? (draft.name !== selected.name || draft.customContext !== (selected.customContext ?? ''))
        : (draft.name.trim().length > 0 || draft.customContext.trim().length > 0);
    const deletable = !!selected && !selected.isBuiltin && !isProTemplate(selected);

    // ── Render ─────────────────────────────────────────────────────────────────────
    return (
        <div className="h-full w-full flex flex-col text-text-primary select-none">
            {/* Header */}
            <div className="flex items-center gap-2.5 px-5 h-14 border-b border-border-subtle shrink-0">
                <LayoutGrid size={17} className="text-text-secondary" />
                <h2 className="text-[15px] font-semibold tracking-tight">{t('Modes')}</h2>
                <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-bg-card border border-border-subtle text-text-tertiary">
                    本地版
                </span>
                <div className="flex-1" />
                <button
                    onClick={startCreate}
                    className="flex items-center gap-1.5 text-xs font-medium px-3 h-8 rounded-lg bg-[color:var(--accent-primary)] text-white hover:opacity-90 active:scale-[0.97] transition"
                >
                    <Plus size={14} /> 新建模式
                </button>
                {onClose && (
                    <button onClick={onClose} className="p-1.5 rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-card transition" aria-label={t('Close')}>
                        <X size={16} />
                    </button>
                )}
            </div>

            <div className="flex-1 flex min-h-0">
                {/* Left: mode list */}
                <div className="w-56 shrink-0 border-r border-border-subtle overflow-y-auto py-2">
                    {modes.map((m) => {
                        const active = activeId === m.id;
                        const selectedRow = selectedId === m.id;
                        const locked = isProTemplate(m) && !hasPro;
                        return (
                            <button
                                key={m.id}
                                onClick={() => select(m)}
                                className={`w-full text-left px-3.5 py-2.5 flex items-center gap-2 transition-colors ${
                                    selectedRow ? 'bg-bg-card' : 'hover:bg-bg-card/60'
                                }`}
                            >
                                <div className="flex-1 min-w-0">
                                    <div className="flex items-center gap-1.5">
                                        <span className={`text-[13px] truncate ${locked ? 'text-text-tertiary' : 'text-text-primary'}`}>
                                            {m.name}
                                        </span>
                                        {locked && <Lock size={11} className="text-text-tertiary shrink-0" />}
                                    </div>
                                    <div className="text-[10px] text-text-tertiary truncate mt-0.5">
                                        {isProTemplate(m) ? m.templateType : (m.isBuiltin ? '通用' : '自定义')}
                                    </div>
                                </div>
                                {active && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />}
                            </button>
                        );
                    })}
                    {loaded && modes.length === 0 && (
                        <p className="px-4 py-6 text-xs text-text-tertiary">还没有模式，点右上角「新建模式」。</p>
                    )}
                </div>

                {/* Right: editor */}
                <div className="flex-1 min-w-0 overflow-y-auto p-5">
                    <AnimatePresence mode="wait" initial={false}>
                        <motion.div
                            key={selectedId ?? 'new'}
                            initial={{ opacity: 0, y: 6 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={{ opacity: 0, y: -6 }}
                            transition={{ duration: 0.16 }}
                        >
                            {selectedLocked ? (
                                <div className="h-full flex flex-col items-center justify-center text-center gap-3 py-16">
                                    <Lock size={26} className="text-text-tertiary" />
                                    <p className="text-sm text-text-secondary max-w-xs">
                                        「{selected?.name}」是 Pro 模板。本地版使用免费的 General 自定义模式。
                                    </p>
                                    {onOpenNativelyAPI && (
                                        <button onClick={onOpenNativelyAPI} className="text-xs text-[color:var(--accent-primary)] hover:underline">
                                            了解 Pro / 试用
                                        </button>
                                    )}
                                </div>
                            ) : (
                                <>
                                    <div className="flex items-center gap-2 mb-1">
                                        <Sparkles size={15} className="text-text-secondary" />
                                        <h3 className="text-sm font-semibold">
                                            {selected ? selected.name : '新建自定义模式'}
                                        </h3>
                                        {selected && activeId === selected.id && (
                                            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400">使用中</span>
                                        )}
                                    </div>
                                    <p className="text-[11px] text-text-tertiary mb-4">
                                        告诉 Natively 在这场会议里该怎么回答。基于免费的 General 模板。
                                    </p>

                                    <label className="block text-xs font-medium text-text-secondary mb-1.5">{t('Name')}</label>
                                    <input
                                        ref={nameRef}
                                        value={draft.name}
                                        onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                                        placeholder="例如：Q2 产品评审 / 技术面试 / 客户成功回访"
                                        maxLength={60}
                                        className="w-full h-9 px-3 rounded-lg bg-bg-card border border-border-subtle text-[13px] text-text-primary placeholder:text-text-tertiary outline-none focus:border-[color:var(--accent-primary)] transition"
                                    />

                                    <label className="block text-xs font-medium text-text-secondary mt-4 mb-1.5">Real-time prompt</label>
                                    <textarea
                                        value={draft.customContext}
                                        onChange={(e) => setDraft((d) => ({ ...d, customContext: e.target.value }))}
                                        placeholder={'这场会议的背景、你的角色、目标和回答要求。\n\n例如：\n我是产品经理，这是 Q2 路线图评审。参会：张三（研发）、李四（设计）。目标：确定优先级与排期。回答用中文，先给结论，涉及排期和人力只依据会议内容，不要编造。'}
                                        maxLength={PROMPT_MAX}
                                        rows={9}
                                        className="w-full px-3 py-2.5 rounded-lg bg-bg-card border border-border-subtle text-[13px] leading-relaxed text-text-primary placeholder:text-text-tertiary outline-none focus:border-[color:var(--accent-primary)] transition resize-y"
                                    />
                                    <div className="text-right text-[10px] text-text-tertiary mt-1">{draft.customContext.length} / {PROMPT_MAX}</div>

                                    {selected && (
                                        <div className="mt-4 rounded-lg border border-border-subtle bg-bg-card/50 px-3 py-2.5">
                                            <div className="flex items-center gap-2">
                                                <Paperclip size={13} className="text-text-secondary" />
                                                <span className="text-xs font-medium text-text-secondary">参考文件</span>
                                                <span className="text-[10px] text-text-tertiary">{referenceFiles.length} 份</span>
                                                <div className="flex-1" />
                                                <button
                                                    onClick={uploadReference}
                                                    disabled={uploading}
                                                    className="text-[11px] text-[color:var(--accent-primary)] hover:underline disabled:opacity-50"
                                                >
                                                    {uploading ? '上传中…' : '添加资料'}
                                                </button>
                                            </div>
                                            {referenceFiles.length > 0 ? (
                                                <div className="mt-2 space-y-1">
                                                    {referenceFiles.map((f) => (
                                                        <div key={f.id} className="flex items-center gap-1.5 text-[11px] text-text-secondary" title={f.fileName}>
                                                            <Check size={11} className="text-emerald-400 shrink-0" />
                                                            <span className="truncate">{f.fileName}</span>
                                                        </div>
                                                    ))}
                                                </div>
                                            ) : (
                                                <p className="text-[11px] text-text-tertiary mt-1.5">可挂 PDF、DOCX、Markdown 等完整资料，回答时按需检索，不占每轮提示词。</p>
                                            )}
                                        </div>
                                    )}

                                    {error && <p className="text-xs text-red-400 mt-2">{error}</p>}
                                    {notice && <p className="text-xs text-emerald-400 mt-2">{notice}</p>}

                                    {/* Actions */}
                                    <div className="flex items-center gap-2 mt-4">
                                        <button
                                            onClick={save}
                                            disabled={saving || (!selected && !draft.name.trim()) || Boolean(selected && !dirty)}
                                            className="flex items-center gap-1.5 px-4 h-9 rounded-lg bg-[color:var(--accent-primary)] text-white text-xs font-medium hover:opacity-90 active:scale-[0.97] disabled:opacity-40 disabled:cursor-default transition"
                                        >
                                            {saving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                                            {selected ? '保存' : '创建'}
                                        </button>

                                        {selected && (
                                            <button
                                                onClick={() => toggleActive(selected)}
                                                disabled={busyId === selected.id}
                                                className={`px-4 h-9 rounded-lg text-xs font-medium border transition active:scale-[0.97] disabled:opacity-50 ${
                                                    activeId === selected.id
                                                        ? 'border-border-subtle text-text-secondary hover:bg-bg-card'
                                                        : 'border-[color:var(--accent-primary)] text-[color:var(--accent-primary)] hover:bg-[color:var(--accent-primary)]/10'
                                                }`}
                                            >
                                                {busyId === selected.id ? <Loader2 size={13} className="animate-spin inline" /> : (activeId === selected.id ? '停用' : '设为当前模式')}
                                            </button>
                                        )}

                                        <div className="flex-1" />

                                        {deletable && !confirmDelete && (
                                            <button onClick={() => setConfirmDelete(true)} className="p-2 rounded-lg text-text-tertiary hover:text-red-400 hover:bg-red-500/10 transition" title="删除这个模式">
                                                <Trash2 size={15} />
                                            </button>
                                        )}
                                        {deletable && confirmDelete && (
                                            <div className="flex items-center gap-1.5">
                                                <button onClick={doDelete} disabled={busyId === selected.id} className="px-3 h-8 rounded-lg bg-red-500/90 text-white text-xs font-medium hover:bg-red-500 transition">
                                                    确认删除
                                                </button>
                                                <button onClick={() => setConfirmDelete(false)} className="px-2.5 h-8 rounded-lg text-xs text-text-secondary hover:bg-bg-card transition">
                                                    取消
                                                </button>
                                            </div>
                                        )}
                                    </div>

                                    {selected?.isBuiltin && !isProTemplate(selected) && (
                                        <p className="text-[11px] text-text-tertiary mt-4">General 是内置模式，可编辑提示词，但不可删除。</p>
                                    )}
                                </>
                            )}
                        </motion.div>
                    </AnimatePresence>
                </div>
            </div>
        </div>
    );
};

export { ModesSettings };
export default ModesSettings;
