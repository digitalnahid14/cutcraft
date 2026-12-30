import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Loader2, Redo2, Undo2 } from 'lucide-react';
import { ExportModal } from './components/ExportModal.tsx';
import { InspectorPanels, type InspectorTab } from './components/InspectorPanels.tsx';
import { JuniorEditorChat } from './components/JuniorEditorChat.tsx';
import { PreviewPlayer9x16 } from './components/PreviewPlayer9x16.tsx';
import {
  UploadWorkspace,
  type RecentProjectSummary,
  type UploadSubmission,
} from './components/UploadWorkspace.tsx';
import { LongToShortsWorkspace } from './components/LongToShortsWorkspace.tsx';
import {
  clearFramecutQueryParams,
  parseFramecutHandoffParams,
  receiveFramecutVideo,
} from './lib/framecutReceiver.ts';
import type {
  EditPlan,
  EditorChatMessage,
  ExportJobState,
  VideoProject,
} from './types/editor.ts';

const DEFAULT_DIGITAL_NAHID_STYLE =
  'Digital Nahid clean educational talking-head editing: vertical 9:16, no upper floating cards or VS headers, small dark rounded opening topic title with yellow category label, subtle 108-114% punch-ins at natural sentence transitions, sentence-case 3-7 word white subtitles with bright yellow (#FFD60A) keyword highlights (smooth fade, no bounce), optional blue-numbered section indicator pills only for multi-step points, strong echo/noise removal, optional ending line "Follow for practical email marketing tips."';

type WorkspaceView = 'upload' | 'long_to_shorts' | InspectorTab;

const CHUNK_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB chunks keep uploads to just a few requests under Cloud Run's 32 MB limit
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function getRetryDelayMs(res: Response | null, attempt: number): number {
  const retryAfter = res?.headers.get('retry-after');
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(12000, Math.round(secs * 1000) + 250);
    }
  }
  const base = Math.min(12000, 1800 * Math.pow(1.75, attempt));
  const jitter = Math.round(Math.random() * 500);
  return Math.round(base + jitter);
}

async function safeFetchJson<T>(
  url: string,
  init?: RequestInit,
  maxRetries = 4
): Promise<T> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, init);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error('Network connection interrupted.');
      if (attempt < maxRetries) {
        await sleep(getRetryDelayMs(null, attempt));
        continue;
      }
      throw lastError;
    }

    const rawText = await res.text();
    let parsed: (T & { error?: string }) | null = null;
    try {
      parsed = JSON.parse(rawText) as T & { error?: string };
    } catch {
      parsed = null;
    }

    // Retry edge/proxy rate-limits (non-JSON 429) and transient gateway errors automatically
    const isProxyRateLimit = res.status === 429 && !parsed?.error;
    const isTransientGateway = RETRYABLE_STATUSES.has(res.status) && res.status !== 429;
    if ((isProxyRateLimit || isTransientGateway) && attempt < maxRetries) {
      await sleep(getRetryDelayMs(res, attempt));
      continue;
    }

    if (!parsed) {
      if (res.status === 429) {
        throw new Error('Server rate limit reached (HTTP 429). Wait a few seconds and retry.');
      }
      throw new Error(
        `Server returned HTTP ${res.status} (${res.statusText || 'unexpected response'}). Please retry.`
      );
    }

    if (!res.ok) {
      throw new Error(parsed.error || `Request failed with status ${res.status}.`);
    }

    return parsed;
  }

  throw lastError || new Error('Request failed after multiple retries. Please try again.');
}

export default function App() {
  const [project, setProject] = useState<VideoProject | null>(null);
  const [view, setView] = useState<WorkspaceView>('upload');
  const [isUploading, setIsUploading] = useState(false);
  const [busyStage, setBusyStage] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [currentTime, setCurrentTime] = useState(0);
  const [seekRequestSec, setSeekRequestSec] = useState<number | null>(null);

  const [chatMessages, setChatMessages] = useState<EditorChatMessage[]>([]);
  const [isDirecting, setIsDirecting] = useState(false);

  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportJob, setExportJob] = useState<ExportJobState>({
    status: 'idle',
    progressPct: 0,
    stage: 'Ready to export',
  });

  const [recentProjects, setRecentProjects] = useState<RecentProjectSummary[]>([]);
  const [undoStack, setUndoStack] = useState<EditPlan[]>([]);
  const [redoStack, setRedoStack] = useState<EditPlan[]>([]);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [framecutStatus, setFramecutStatus] = useState<'idle' | 'receiving' | 'error'>('idle');
  const [framecutMessage, setFramecutMessage] = useState<string | null>(null);
  const [framecutDetail, setFramecutDetail] = useState<string | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const savedBadgeTimerRef = useRef<number | null>(null);
  const framecutHandledRef = useRef(false);
  const uploadHandlerRef = useRef<((submission: UploadSubmission) => Promise<void>) | null>(null);
  const projectRef = useRef<VideoProject | null>(project);
  projectRef.current = project;

  const refreshRecentProjects = useCallback(async () => {
    try {
      const data = await safeFetchJson<{ projects?: RecentProjectSummary[] }>(
        '/api/projects',
        undefined,
        2
      );
      if (Array.isArray(data.projects)) {
        setRecentProjects(data.projects.slice(0, 4));
      }
    } catch {
      // Non-critical list fetch; ignore transient errors
    }
  }, []);

  useEffect(() => {
    void refreshRecentProjects();
  }, [refreshRecentProjects]);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      if (savedBadgeTimerRef.current) window.clearTimeout(savedBadgeTimerRef.current);
    };
  }, []);

  const persistEditPlan = useCallback((projectId: string, nextPlan: EditPlan) => {
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
    }
    if (savedBadgeTimerRef.current) {
      window.clearTimeout(savedBadgeTimerRef.current);
    }
    setSaveStatus('saving');
    saveTimerRef.current = window.setTimeout(async () => {
      try {
        const res = await fetch(`/api/projects/${projectId}/plan`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ editPlan: nextPlan }),
        });
        if (res.ok) {
          setSaveStatus('saved');
          savedBadgeTimerRef.current = window.setTimeout(() => {
            setSaveStatus('idle');
          }, 1800);
        } else {
          setSaveStatus('idle');
        }
      } catch {
        setSaveStatus('idle');
      }
    }, 650);
  }, []);

  const handleUpdatePlan = useCallback(
    (nextPlan: EditPlan) => {
      const cur = projectRef.current;
      if (!cur) return;
      if (cur.editPlan) {
        const snapshot = cur.editPlan;
        setUndoStack((hist) => [...hist.slice(-24), snapshot]);
        setRedoStack([]);
      }
      persistEditPlan(cur.id, nextPlan);
      setProject({ ...cur, editPlan: nextPlan });
    },
    [persistEditPlan]
  );

  const handleUndo = useCallback(() => {
    const cur = projectRef.current;
    if (!cur?.editPlan || undoStack.length === 0) return;
    const previous = undoStack[undoStack.length - 1];
    const currentPlan = cur.editPlan;
    setUndoStack((hist) => hist.slice(0, -1));
    setRedoStack((r) => [...r.slice(-24), currentPlan]);
    persistEditPlan(cur.id, previous);
    setProject({ ...cur, editPlan: previous });
  }, [undoStack, persistEditPlan]);

  const handleRedo = useCallback(() => {
    const cur = projectRef.current;
    if (!cur?.editPlan || redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    const currentPlan = cur.editPlan;
    setRedoStack((hist) => hist.slice(0, -1));
    setUndoStack((u) => [...u.slice(-24), currentPlan]);
    persistEditPlan(cur.id, next);
    setProject({ ...cur, editPlan: next });
  }, [redoStack, persistEditPlan]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo]);

  const handleDeleteProject = useCallback(
    async (item: RecentProjectSummary) => {
      setErrorMessage(null);
      try {
        await safeFetchJson<{ ok: boolean; deletedIds?: string[] }>(
          `/api/projects/${item.id}?removeDuplicates=1`,
          { method: 'DELETE' },
          3
        );
        setRecentProjects((prev) => prev.filter((p) => p.id !== item.id));
        if (project?.id === item.id) {
          setProject(null);
          setView('upload');
          setChatMessages([]);
          setUndoStack([]);
          setRedoStack([]);
          setCurrentTime(0);
        }
        void refreshRecentProjects();
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Could not remove uploaded video.');
      }
    },
    [project?.id, refreshRecentProjects]
  );

  const handleOpenStudioProjectFromLong = async (
    projectId: string,
    reused: boolean,
    preferredStyle: string,
    clipTitle: string
  ) => {
    setErrorMessage(null);
    setView('upload');
    setIsUploading(true);
    setBusyStage(
      reused ? `Opening "${clipTitle}" in Studio...` : `Preparing "${clipTitle}" for 1080p Studio editing...`
    );

    try {
      if (reused) {
        const data = await safeFetchJson<{ project: VideoProject; exportJob?: ExportJobState }>(
          `/api/projects/${projectId}`,
          undefined,
          6
        );
        setProject(data.project);
        setCurrentTime(0);
        if (data.exportJob) setExportJob(data.exportJob);
        if (data.project.editPlan) {
          applyCompletedEditPlan(data.project, data.project.editPlan);
          setView('cuts');
          setIsUploading(false);
          setBusyStage('');
          return;
        }
        await runAnalysisForProject(data.project, preferredStyle, false);
        return;
      }

      let preparedProject: VideoProject | null = null;
      let autoEditPlan: EditPlan | null = null;
      let alreadyAnalyzing = false;

      while (!preparedProject) {
        const { prepareJob, analyzeJob } = await safeFetchJson<{
          prepareJob: {
            status: 'idle' | 'preparing' | 'ready' | 'error';
            stage: string;
            project?: VideoProject;
            error?: string;
          };
          analyzeJob?: {
            status: 'idle' | 'analyzing' | 'done' | 'error';
            stage: string;
            editPlan?: EditPlan;
            error?: string;
          };
        }>(`/api/projects/${projectId}/prepare-status?waitMs=12000`, undefined, 10);

        setBusyStage(prepareJob.stage);
        if (prepareJob.status === 'error') {
          throw new Error(prepareJob.error || 'Clip preparation failed.');
        }
        if (prepareJob.status === 'ready' && prepareJob.project) {
          preparedProject = prepareJob.project;
          if (analyzeJob?.status === 'done' && analyzeJob.editPlan) {
            autoEditPlan = analyzeJob.editPlan;
          } else if (analyzeJob?.status === 'analyzing') {
            alreadyAnalyzing = true;
          } else if (analyzeJob?.status === 'error') {
            setProject(preparedProject);
            throw new Error(analyzeJob.error || 'AI clip analysis failed.');
          }
        }
        if (!preparedProject) {
          await sleep(600);
        }
      }

      setProject(preparedProject);
      setCurrentTime(0);

      if (autoEditPlan) {
        applyCompletedEditPlan(preparedProject, autoEditPlan);
        setView('cuts');
        void refreshRecentProjects();
        setIsUploading(false);
        setBusyStage('');
        return;
      }

      await runAnalysisForProject(preparedProject, preferredStyle, alreadyAnalyzing);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not open clip in Studio.');
      setIsUploading(false);
      setBusyStage('');
    }
  };

  const handleUploadAndAnalyze = async (submission: UploadSubmission) => {
    setErrorMessage(null);
    setIsUploading(true);
    setBusyStage('Creating studio workspace...');

    try {
      // 1. Initialize workspace
      const { projectId } = await safeFetchJson<{ projectId: string }>('/api/projects/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          niche: submission.niche,
          platform: submission.platform,
          framingMode: submission.framingMode,
          scriptNotes: submission.scriptNotes,
        }),
      });

      let partNames: string[] = [];
      let partSizes: number[] = [];

      if (submission.videoUrl) {
        // 2A. Fetch direct video URL on server into raw/part_0
        setBusyStage('Fetching video from URL & verifying stream...');
        const fetched = await safeFetchJson<{
          ok: boolean;
          originalName: string;
          sizeBytes: number;
        }>(`/api/projects/${projectId}/fetch-url`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ videoUrl: submission.videoUrl }),
        });
        partNames = [fetched.originalName];
        partSizes = [fetched.sizeBytes];
      } else {
        // 2B. Upload each raw clip in 4 MB chunks
        const totalBytes = submission.files.reduce((sum, f) => sum + f.size, 0);
        let uploadedBytes = 0;

        for (let partIndex = 0; partIndex < submission.files.length; partIndex++) {
          const file = submission.files[partIndex];
          const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE_BYTES));

          for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
            const start = chunkIndex * CHUNK_SIZE_BYTES;
            const end = Math.min(file.size, start + CHUNK_SIZE_BYTES);
            const slice = file.slice(start, end);

            const pct = Math.min(99, Math.round(((uploadedBytes + end) / Math.max(1, totalBytes)) * 100));
            setBusyStage(
              `Uploading Part ${partIndex + 1}/${submission.files.length} · ${pct}%`
            );

            await safeFetchJson<{ ok: boolean }>(
              `/api/projects/${projectId}/upload-chunk?partIndex=${partIndex}&chunkIndex=${chunkIndex}&fileName=${encodeURIComponent(
                file.name
              )}`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/octet-stream' },
                body: slice,
              }
            );
            if (chunkIndex < totalChunks - 1 || partIndex < submission.files.length - 1) {
              await sleep(150);
            }
          }
          uploadedBytes += file.size;
        }
        partNames = submission.files.map((f) => f.name);
        partSizes = submission.files.map((f) => f.size);
      }

      // 3. Kick off server-chained FFmpeg normalization -> Gemini analysis (minimizes client round-trips)
      setBusyStage('Normalizing 1080p timeline & extracting audio...');
      await safeFetchJson('/api/projects/' + projectId + '/prepare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          partNames,
          partSizes,
          autoAnalyze: true,
          preferredStyle: submission.preferredStyle,
        }),
      });

      let preparedProject: VideoProject | null = null;
      let autoEditPlan: EditPlan | null = null;
      let alreadyAnalyzing = false;

      while (!preparedProject) {
        const { prepareJob, analyzeJob } = await safeFetchJson<{
          prepareJob: {
            status: 'idle' | 'preparing' | 'ready' | 'error';
            stage: string;
            project?: VideoProject;
            error?: string;
          };
          analyzeJob?: {
            status: 'idle' | 'analyzing' | 'done' | 'error';
            stage: string;
            editPlan?: EditPlan;
            error?: string;
          };
        }>(`/api/projects/${projectId}/prepare-status?waitMs=12000`, undefined, 10);

        setBusyStage(prepareJob.stage);
        if (prepareJob.status === 'error') {
          throw new Error(prepareJob.error || 'Video preparation failed.');
        }
        if (prepareJob.status === 'ready' && prepareJob.project) {
          preparedProject = prepareJob.project;
          if (analyzeJob?.status === 'done' && analyzeJob.editPlan) {
            autoEditPlan = analyzeJob.editPlan;
          } else if (analyzeJob?.status === 'analyzing') {
            alreadyAnalyzing = true;
          } else if (analyzeJob?.status === 'error') {
            setProject(preparedProject);
            throw new Error(analyzeJob.error || 'AI video analysis failed.');
          }
        }
        if (!preparedProject) {
          await sleep(600);
        }
      }

      setProject(preparedProject);
      setCurrentTime(0);

      if (autoEditPlan) {
        applyCompletedEditPlan(preparedProject, autoEditPlan);
        void refreshRecentProjects();
        return;
      }

      await runAnalysisForProject(preparedProject, submission.preferredStyle, alreadyAnalyzing);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unexpected processing error.');
      void refreshRecentProjects();
    } finally {
      setIsUploading(false);
      setBusyStage('');
    }
  };

  uploadHandlerRef.current = handleUploadAndAnalyze;

  const handleDismissFramecutNotice = useCallback(() => {
    setFramecutStatus('idle');
    setFramecutMessage(null);
    setFramecutDetail(null);
    clearFramecutQueryParams();
  }, []);

  // Receive video directly from Framecut when launched with ?source=framecut
  useEffect(() => {
    if (framecutHandledRef.current) return;
    const handoff = parseFramecutHandoffParams(window.location.search);
    if (!handoff) return;

    framecutHandledRef.current = true;
    const receivingLabel = handoff.meta?.title
      ? `Receiving "${handoff.meta.title}" from Framecut...`
      : 'Receiving video from Framecut...';
    setView('upload');
    setErrorMessage(null);
    setFramecutStatus('receiving');
    setFramecutMessage(receivingLabel);
    setFramecutDetail(null);
    setIsUploading(true);
    setBusyStage(receivingLabel);

    void (async () => {
      const outcome = await receiveFramecutVideo(handoff);
      if (!outcome.ok) {
        setIsUploading(false);
        setBusyStage('');
        setFramecutStatus('error');
        setFramecutMessage(outcome.message);
        setFramecutDetail(outcome.detail ?? null);
        return;
      }

      // Clear handoff query params once received so refreshing does not re-import
      clearFramecutQueryParams();
      setFramecutStatus('idle');
      setFramecutMessage(null);
      setFramecutDetail(null);

      const uploadFn = uploadHandlerRef.current;
      if (!uploadFn) {
        setIsUploading(false);
        setBusyStage('');
        setFramecutStatus('error');
        setFramecutMessage('Could not initialize the editor for the Framecut video. Please upload it manually.');
        return;
      }

      await uploadFn({
        files: [outcome.file],
        niche: 'Email Marketing Freelancer Personal Brand',
        platform: 'Instagram Reels',
        framingMode: 'crop',
        scriptNotes: '',
        preferredStyle: DEFAULT_DIGITAL_NAHID_STYLE,
      });
    })();
  }, []);

  const applyCompletedEditPlan = (targetProject: VideoProject, editPlan: EditPlan) => {
    setProject({ ...targetProject, editPlan });
    setUndoStack([]);
    setRedoStack([]);
    setSaveStatus('idle');
    setChatMessages([
      {
        id: `msg_init_${Date.now()}`,
        role: 'editor',
        text: `${editPlan.summary} Subtitles and graphics are anchored to your exact spoken timestamps. Tell me if you want any tweaks.`,
        timestamp: new Date().toISOString(),
      },
    ]);
    if (view === 'upload' || view === 'long_to_shorts') {
      setView('cuts');
    }
  };

  const handleResumeProject = async (item: RecentProjectSummary, preferredStyle: string) => {
    setErrorMessage(null);
    setIsUploading(true);
    setBusyStage(item.hasEditPlan ? 'Opening saved project...' : 'Loading uploaded footage...');
    try {
      const data = await safeFetchJson<{ project: VideoProject; exportJob?: ExportJobState }>(
        `/api/projects/${item.id}`,
        undefined,
        6
      );
      setProject(data.project);
      setCurrentTime(0);
      if (data.exportJob) {
        setExportJob(data.exportJob);
      }
      if (data.project.editPlan) {
        applyCompletedEditPlan(data.project, data.project.editPlan);
        setIsUploading(false);
        setBusyStage('');
        return;
      }
      await runAnalysisForProject(data.project, preferredStyle, false);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not open saved project.');
      setIsUploading(false);
      setBusyStage('');
    }
  };

  const runAnalysisForProject = async (
    targetProject: VideoProject,
    preferredStyle: string,
    skipStartPost = false
  ) => {
    setErrorMessage(null);
    setIsUploading(true);
    setBusyStage('AI Junior Editor is watching & planning cuts, color, audio & captions...');

    try {
      if (!skipStartPost) {
        await safeFetchJson(`/api/projects/${targetProject.id}/analyze`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preferredStyle }),
        });
      }

      let editPlan: EditPlan | null = null;
      while (!editPlan) {
        const { analyzeJob } = await safeFetchJson<{
          analyzeJob: {
            status: 'idle' | 'analyzing' | 'done' | 'error';
            stage: string;
            editPlan?: EditPlan;
            error?: string;
          };
        }>(`/api/projects/${targetProject.id}/analyze-status?waitMs=12000`, undefined, 10);

        if (analyzeJob.stage) {
          setBusyStage(analyzeJob.stage);
        }
        if (analyzeJob.status === 'error') {
          throw new Error(analyzeJob.error || 'AI video analysis failed.');
        }
        if (analyzeJob.status === 'done' && analyzeJob.editPlan) {
          editPlan = analyzeJob.editPlan;
        }
        if (!editPlan) {
          await sleep(600);
        }
      }

      applyCompletedEditPlan(targetProject, editPlan);
      void refreshRecentProjects();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'AI analysis failed.');
    } finally {
      setIsUploading(false);
      setBusyStage('');
    }
  };

  const handleDirectEditor = async (instruction: string) => {
    if (!project || !project.editPlan || isDirecting) return;

    const userMsg: EditorChatMessage = {
      id: `msg_u_${Date.now()}`,
      role: 'user',
      text: instruction,
      timestamp: new Date().toISOString(),
    };
    const nextHistory = [...chatMessages, userMsg];
    setChatMessages(nextHistory);
    setIsDirecting(true);
    setErrorMessage(null);

    try {
      const data = await safeFetchJson<{
        editorReply?: string;
        appliedChanges?: string[];
        editPlan: EditPlan;
      }>(`/api/projects/${project.id}/direct`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instruction,
          currentTimeSec: currentTime,
          chatHistory: nextHistory,
        }),
      });

      const cur = projectRef.current;
      if (cur?.editPlan) {
        const snapshot = cur.editPlan;
        setUndoStack((hist) => [...hist.slice(-24), snapshot]);
        setRedoStack([]);
      }
      setProject((prev) => (prev ? { ...prev, editPlan: data.editPlan } : prev));
      setSaveStatus('saved');
      if (savedBadgeTimerRef.current) window.clearTimeout(savedBadgeTimerRef.current);
      savedBadgeTimerRef.current = window.setTimeout(() => setSaveStatus('idle'), 1800);
      setChatMessages((prev) => [
        ...prev,
        {
          id: `msg_e_${Date.now()}`,
          role: 'editor',
          text: data.editorReply || 'Applied your revision to the timeline.',
          appliedChanges: Array.isArray(data.appliedChanges) ? data.appliedChanges : undefined,
          timestamp: new Date().toISOString(),
        },
      ]);
    } catch (err) {
      setChatMessages((prev) => [
        ...prev,
        {
          id: `msg_err_${Date.now()}`,
          role: 'editor',
          text:
            err instanceof Error
              ? err.message
              : 'Could not apply that change. Please try rephrasing.',
          timestamp: new Date().toISOString(),
        },
      ]);
    } finally {
      setIsDirecting(false);
    }
  };

  const startExport = async () => {
    if (!project || !project.editPlan) return;

    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }

    try {
      await safeFetchJson(`/api/projects/${project.id}/plan`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ editPlan: project.editPlan }),
      });

      setExportModalOpen(true);
      setExportJob({
        status: 'rendering',
        progressPct: 5,
        stage: 'Starting FFmpeg render...',
      });

      const data = await safeFetchJson<{ exportJob?: ExportJobState }>(
        `/api/projects/${project.id}/export`,
        { method: 'POST' }
      );
      if (data.exportJob) {
        setExportJob(data.exportJob);
      }
    } catch (err) {
      setExportModalOpen(true);
      setExportJob({
        status: 'error',
        progressPct: 0,
        stage: 'Render failed',
        error: err instanceof Error ? err.message : 'Could not start export.',
      });
    }
  };

  // Long-poll export status while rendering (minimal request count, instant updates)
  useEffect(() => {
    if (!project || exportJob.status !== 'rendering') return;
    let cancelled = false;
    let timerId: number | null = null;

    const poll = async () => {
      try {
        const data = await safeFetchJson<{ exportJob?: ExportJobState }>(
          `/api/projects/${project.id}/export-status?waitMs=12000`,
          undefined,
          8
        );
        if (!cancelled && data.exportJob) {
          setExportJob(data.exportJob);
          if (data.exportJob.status !== 'rendering') return;
        }
        if (!cancelled) {
          timerId = window.setTimeout(poll, 800);
        }
      } catch {
        if (!cancelled) {
          timerId = window.setTimeout(poll, 4500);
        }
      }
    };

    timerId = window.setTimeout(poll, 800);
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [project, exportJob.status]);

  const hasPlan = Boolean(project?.editPlan);
  const activeInspectorTab: InspectorTab =
    view === 'upload' || view === 'long_to_shorts' ? 'cuts' : view;

  return (
    <div className="min-h-screen bg-[#0B0D11] text-[#F1F5F9]">
      {/* Strict 3-Zone Top Bar */}
      <header className="border-b border-white/10 bg-[#0F1218]">
        <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-8 px-6 py-3.5">
          {/* Zone 1: Single-line Brand Wordmark */}
          <button
            type="button"
            onClick={() => setView('upload')}
            className="font-display text-lg font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0"
          >
            CutCraft Studio
          </button>

          {/* Zone 2: Concise single-line navigation links */}
          <nav className="hidden md:flex items-center gap-6 text-sm font-medium">
            <button
              type="button"
              onClick={() => setView('upload')}
              className={`border-b-2 py-1 transition-colors whitespace-nowrap shrink-0 ${
                view === 'upload'
                  ? 'border-amber-400 text-slate-100'
                  : 'border-transparent text-slate-400 hover:text-slate-100'
              }`}
            >
              New Footage
            </button>
            <button
              type="button"
              onClick={() => setView('long_to_shorts')}
              className={`border-b-2 py-1 transition-colors whitespace-nowrap shrink-0 ${
                view === 'long_to_shorts'
                  ? 'border-amber-400 text-slate-100'
                  : 'border-transparent text-slate-400 hover:text-slate-100'
              }`}
            >
              Long → Shorts
            </button>
            <button
              type="button"
              disabled={!hasPlan}
              onClick={() => setView('cuts')}
              className={`border-b-2 py-1 transition-colors whitespace-nowrap shrink-0 disabled:cursor-not-allowed disabled:opacity-40 ${
                view === 'cuts'
                  ? 'border-amber-400 text-slate-100'
                  : 'border-transparent text-slate-400 hover:text-slate-100'
              }`}
            >
              Timeline &amp; Cuts
            </button>
            <button
              type="button"
              disabled={!hasPlan}
              onClick={() => setView('color_audio')}
              className={`border-b-2 py-1 transition-colors whitespace-nowrap shrink-0 disabled:cursor-not-allowed disabled:opacity-40 ${
                view === 'color_audio'
                  ? 'border-amber-400 text-slate-100'
                  : 'border-transparent text-slate-400 hover:text-slate-100'
              }`}
            >
              Color &amp; Audio
            </button>
            <button
              type="button"
              disabled={!hasPlan}
              onClick={() => setView('captions_graphics')}
              className={`border-b-2 py-1 transition-colors whitespace-nowrap shrink-0 disabled:cursor-not-allowed disabled:opacity-40 ${
                view === 'captions_graphics'
                  ? 'border-amber-400 text-slate-100'
                  : 'border-transparent text-slate-400 hover:text-slate-100'
              }`}
            >
              Captions &amp; Titles
            </button>
          </nav>

          {/* Zone 3: Single Primary Action */}
          <div className="shrink-0">
            <button
              type="button"
              disabled={!hasPlan || exportJob.status === 'rendering'}
              onClick={startExport}
              className="inline-flex items-center gap-2 rounded-lg bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-400 disabled:cursor-not-allowed disabled:bg-white/10 disabled:text-slate-500 whitespace-nowrap shrink-0"
            >
              {exportJob.status === 'rendering' && (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              )}
              <span>Export {project?.editPlan?.aspectRatio ?? '9:16'} MP4</span>
            </button>
          </div>
        </div>

        {/* Mobile Nav Row */}
        <div className="flex items-center gap-4 overflow-x-auto border-t border-white/8 px-6 py-2 md:hidden">
          {(
            [
              ['upload', 'New Footage', true],
              ['long_to_shorts', 'Long → Shorts', true],
              ['cuts', 'Timeline & Cuts', hasPlan],
              ['color_audio', 'Color & Audio', hasPlan],
              ['captions_graphics', 'Captions & Titles', hasPlan],
            ] as const
          )
            .filter(([, , enabled]) => enabled)
            .map(([tabId, label]) => (
              <button
                key={tabId}
                type="button"
                onClick={() => setView(tabId)}
                className={`text-xs font-medium whitespace-nowrap shrink-0 ${
                  view === tabId ? 'text-amber-400' : 'text-slate-400'
                }`}
              >
                {label}
              </button>
            ))}
        </div>
      </header>

      {/* Main Content */}
      {view === 'long_to_shorts' ? (
        <LongToShortsWorkspace
          safeFetchJson={safeFetchJson}
          onOpenStudioProject={handleOpenStudioProjectFromLong}
        />
      ) : view === 'upload' || !project || !project.editPlan ? (
        <UploadWorkspace
          onProjectReady={handleUploadAndAnalyze}
          recentProjects={recentProjects}
          onResumeProject={handleResumeProject}
          onDeleteProject={handleDeleteProject}
          canRetryAnalysis={Boolean(project && !project.editPlan)}
          onRetryAnalysis={(style) =>
            project ? runAnalysisForProject(project, style) : Promise.resolve()
          }
          isBusy={isUploading}
          busyStage={busyStage}
          errorMessage={errorMessage}
          framecutStatus={framecutStatus}
          framecutMessage={framecutMessage}
          framecutDetail={framecutDetail}
          onDismissFramecutNotice={handleDismissFramecutNotice}
        />
      ) : (
        <main className="mx-auto max-w-[1440px] px-6 py-6 animate-view-enter">
          {isUploading && busyStage && (
            <div className="mb-4 flex items-center gap-2.5 rounded-xl border border-amber-400/35 bg-amber-500/10 px-4 py-2.5 text-xs font-medium text-amber-200">
              <Loader2 className="h-4 w-4 animate-spin shrink-0 text-amber-400" />
              <span>{busyStage}</span>
            </div>
          )}

          {errorMessage && (
            <div className="mb-4 rounded-xl border border-red-500/35 bg-red-950/40 px-4 py-2.5 text-xs text-red-200">
              {errorMessage}
            </div>
          )}

          <div className="mb-5 flex flex-wrap items-end justify-between gap-3 border-b border-white/8 pb-4">
            <div className="min-w-0">
              <p className="text-xs text-slate-400">
                {project.platform} · {project.niche} · {project.clips.length}{' '}
                {project.clips.length === 1 ? 'clip' : 'clips'}
              </p>
              <h1 className="mt-0.5 truncate text-lg font-bold text-slate-100">
                {project.editPlan.suggestedHookTitle}
              </h1>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs text-slate-400">
              <div className="flex items-center gap-1 border-r border-white/10 pr-3">
                <button
                  type="button"
                  disabled={undoStack.length === 0 || isDirecting}
                  onClick={handleUndo}
                  aria-label="Undo last edit"
                  title="Undo (Ctrl/Cmd+Z)"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-300 transition-colors hover:bg-white/[0.06] hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-30"
                >
                  <Undo2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={redoStack.length === 0 || isDirecting}
                  onClick={handleRedo}
                  aria-label="Redo edit"
                  title="Redo (Ctrl/Cmd+Shift+Z)"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-300 transition-colors hover:bg-white/[0.06] hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-30"
                >
                  <Redo2 className="h-3.5 w-3.5" />
                </button>
              </div>
              {saveStatus === 'saving' && (
                <span className="inline-flex items-center gap-1 text-slate-400">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Saving…
                </span>
              )}
              {saveStatus === 'saved' && (
                <span className="inline-flex items-center gap-1 text-emerald-400">
                  <Check className="h-3 w-3" />
                  Saved
                </span>
              )}
              <span className="font-mono tabular-nums">
                {project.width}×{project.height} · {project.totalDurationSec.toFixed(1)}s raw
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-start">
            {/* Left/Center Monitor Column */}
            <div className="lg:col-span-5 lg:sticky lg:top-6 space-y-5">
              <PreviewPlayer9x16
                projectId={project.id}
                totalDurationSec={project.totalDurationSec}
                editPlan={project.editPlan}
                currentTime={currentTime}
                onTimeUpdate={setCurrentTime}
                seekRequestSec={seekRequestSec}
                onClearSeekRequest={() => setSeekRequestSec(null)}
                onChangeSpeed={(speed) =>
                  project.editPlan &&
                  handleUpdatePlan({
                    ...project.editPlan,
                    playbackSpeed: speed,
                  })
                }
                onChangeFraming={(aspectRatio, igSafeZone) =>
                  project.editPlan &&
                  handleUpdatePlan({
                    ...project.editPlan,
                    aspectRatio,
                    igSafeZone,
                  })
                }
              />
            </div>

            {/* Right Studio Inspector + AI Junior Editor Command Bar */}
            <div className="lg:col-span-7 space-y-6">
              <JuniorEditorChat
                messages={chatMessages}
                isBusy={isDirecting}
                currentTimeSec={currentTime}
                canUndo={undoStack.length > 0}
                onUndo={handleUndo}
                onClearChat={() => setChatMessages([])}
                onSendInstruction={handleDirectEditor}
              />

              <InspectorPanels
                activeTab={activeInspectorTab}
                editPlan={project.editPlan}
                totalDurationSec={project.totalDurationSec}
                currentTime={currentTime}
                onUpdatePlan={handleUpdatePlan}
                onSeekTo={(sec) => setSeekRequestSec(sec)}
                isReanalyzing={isUploading}
                onReanalyzeVoice={() =>
                  void runAnalysisForProject(
                    project,
                    'Punchy creator style with tight voice-synced captions and high-density motion graphics'
                  )
                }
              />
            </div>
          </div>
        </main>
      )}

      {project && (
        <ExportModal
          projectId={project.id}
          job={exportJob}
          playbackSpeed={project.editPlan?.playbackSpeed}
          aspectRatio={project.editPlan?.aspectRatio}
          isOpen={exportModalOpen}
          onClose={() => setExportModalOpen(false)}
          onRetryExport={startExport}
        />
      )}
    </div>
  );
}
