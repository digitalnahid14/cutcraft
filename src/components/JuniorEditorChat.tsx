import React, { useEffect, useRef, useState } from 'react';
import { Check, Clock, Loader2, RotateCcw, Send, Trash2 } from 'lucide-react';
import type { EditorChatMessage } from '../types/editor.ts';

interface JuniorEditorChatProps {
  messages: EditorChatMessage[];
  isBusy: boolean;
  currentTimeSec: number;
  canUndo: boolean;
  onUndo: () => void;
  onClearChat: () => void;
  onSendInstruction: (instruction: string) => Promise<void>;
}

type DirectionCategory = 'hook_cuts' | 'graphics' | 'color_audio' | 'format_speed';

const DIRECTION_CATEGORIES: Array<{
  id: DirectionCategory;
  label: string;
  prompts: string[];
}> = [
  {
    id: 'hook_cuts',
    label: 'Hook & Cuts',
    prompts: [
      'Make the opening topic title sharper',
      'Tighten pauses and add subtle 110% punch-ins',
      'Remove the pause right here',
    ],
  },
  {
    id: 'graphics',
    label: 'Titles & Subs',
    prompts: [
      'Add a section indicator here',
      'Highlight the key word in yellow',
      'Turn on the ending follow CTA',
    ],
  },
  {
    id: 'color_audio',
    label: 'Color & Audio',
    prompts: [
      'Apply Hormozi Clean Studio color grade',
      'Set echo reduction to strong and boost voice clarity',
      'Make lighting crisper with slightly warmer skin tones',
    ],
  },
  {
    id: 'format_speed',
    label: 'Format & Speed',
    prompts: [
      'Keep edits inside the Instagram 4:5 safe zone',
      'Speed up the video slightly to 1.1x',
      'Switch framing to 4:5 for Instagram Feed',
    ],
  },
];

function formatPlayhead(sec: number): string {
  const safe = Math.max(0, sec);
  const mins = Math.floor(safe / 60);
  const rem = Math.floor(safe % 60);
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

export function JuniorEditorChat({
  messages,
  isBusy,
  currentTimeSec,
  canUndo,
  onUndo,
  onClearChat,
  onSendInstruction,
}: JuniorEditorChatProps) {
  const [input, setInput] = useState('');
  const [activeCategory, setActiveCategory] = useState<DirectionCategory>('hook_cuts');
  const feedRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const el = feedRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, isBusy]);

  const submit = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || isBusy) return;
    setInput('');
    await onSendInstruction(trimmed);
  };

  const insertTimestamp = () => {
    const stamp = formatPlayhead(currentTimeSec);
    setInput((prev) => {
      const next = prev.trim() ? `${prev.trim()} at ${stamp}` : `At ${stamp}, `;
      return next;
    });
    inputRef.current?.focus();
  };

  const activeGroup =
    DIRECTION_CATEGORIES.find((c) => c.id === activeCategory) ?? DIRECTION_CATEGORIES[0];

  return (
    <section className="rounded-xl border border-white/10 bg-[#11141B] p-5">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/8 pb-3.5">
        <div>
          <div className="flex items-baseline gap-2">
            <h3 className="text-sm font-semibold text-slate-100">Junior Editor</h3>
            <span className="text-xs font-medium text-amber-400">Level 1</span>
          </div>
          <p className="mt-0.5 text-xs text-slate-400">
            Plain-English revisions synced to your spoken words and playhead position
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          {canUndo && (
            <button
              type="button"
              disabled={isBusy}
              onClick={onUndo}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-white/10 px-2.5 text-xs font-medium text-slate-300 transition-colors hover:border-white/25 hover:text-slate-100 disabled:opacity-40 whitespace-nowrap"
              title="Undo the last edit (Ctrl/Cmd+Z)"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Undo</span>
            </button>
          )}
          {messages.length > 0 && (
            <button
              type="button"
              disabled={isBusy}
              onClick={onClearChat}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-white/[0.05] hover:text-slate-200 disabled:opacity-40"
              aria-label="Clear editor chat"
              title="Clear conversation"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Conversation feed */}
      {(messages.length > 0 || isBusy) && (
        <div
          ref={feedRef}
          className="mt-3.5 max-h-48 space-y-2.5 overflow-y-auto pr-1 scroll-smooth"
        >
          {messages.map((msg) => (
            <div
              key={msg.id}
              className={`rounded-lg px-3.5 py-2.5 text-xs leading-relaxed ${
                msg.role === 'user'
                  ? 'ml-10 bg-[#1B202B] text-slate-100'
                  : 'mr-6 border-b border-white/6 bg-white/[0.025] text-slate-300'
              }`}
            >
              <p>
                <span className="mr-1.5 font-semibold text-amber-400">
                  {msg.role === 'user' ? 'You' : 'Editor'}
                </span>
                <span className="text-slate-500">·</span>{' '}
                <span>{msg.text}</span>
              </p>

              {msg.role === 'editor' && msg.appliedChanges && msg.appliedChanges.length > 0 && (
                <ul className="mt-2 space-y-1 border-t border-white/6 pt-2">
                  {msg.appliedChanges.map((change, i) => (
                    <li
                      key={`${msg.id}-chg-${i}`}
                      className="flex items-start gap-1.5 text-[11px] text-emerald-300/90"
                    >
                      <Check className="mt-0.5 h-3 w-3 shrink-0 text-emerald-400" />
                      <span>{change}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}

          {isBusy && (
            <div className="mr-6 flex items-center gap-2 rounded-lg bg-white/[0.025] px-3.5 py-2.5 text-xs text-slate-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-400 shrink-0" />
              <span>Applying revision and syncing timestamps...</span>
            </div>
          )}
        </div>
      )}

      {/* Categorized one-click direction presets */}
      <div className="mt-3.5 border-t border-white/6 pt-3">
        <div className="flex items-center gap-4 overflow-x-auto pb-2 text-xs">
          {DIRECTION_CATEGORIES.map((cat) => {
            const active = cat.id === activeCategory;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => setActiveCategory(cat.id)}
                className={`border-b-2 pb-1 font-medium transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'border-amber-400 text-slate-100'
                    : 'border-transparent text-slate-500 hover:text-slate-300'
                }`}
              >
                {cat.label}
              </button>
            );
          })}
        </div>

        <div className="mt-1 flex flex-wrap gap-1.5">
          {activeGroup.prompts.map((prompt) => (
            <button
              key={prompt}
              type="button"
              disabled={isBusy}
              onClick={() => void submit(prompt)}
              className="rounded-md border border-white/8 bg-white/[0.025] px-2.5 py-1.5 text-left text-[11px] font-medium text-slate-300 transition-colors hover:border-amber-400/45 hover:bg-amber-500/[0.08] hover:text-amber-200 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {prompt}
            </button>
          ))}
        </div>
      </div>

      {/* Prompt input with 1-click playhead timestamp anchor */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit(input);
        }}
        className="mt-3 flex items-center gap-2"
      >
        <div className="flex flex-1 items-center gap-1.5 rounded-lg border border-white/12 bg-[#0B0D11] pl-2 pr-3 focus-within:border-amber-400/70">
          <button
            type="button"
            disabled={isBusy}
            onClick={insertTimestamp}
            className="inline-flex h-7 items-center gap-1 rounded px-2 font-mono text-[11px] text-amber-300 transition-colors hover:bg-amber-500/12 disabled:opacity-40 whitespace-nowrap shrink-0 tabular-nums"
            title="Insert current playhead timestamp into your instruction"
          >
            <Clock className="h-3 w-3" />
            <span>{formatPlayhead(currentTimeSec)}</span>
          </button>
          <input
            ref={inputRef}
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={isBusy}
            placeholder="Ask for any cut, graphic, color, echo, speed, or ratio tweak..."
            className="w-full bg-transparent py-2.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
          />
        </div>
        <button
          type="submit"
          disabled={!input.trim() || isBusy}
          className="inline-flex h-[38px] items-center gap-1.5 rounded-lg bg-amber-500 px-4 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-400 disabled:cursor-not-allowed disabled:bg-amber-500/40 whitespace-nowrap shrink-0"
        >
          {isBusy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Send className="h-3.5 w-3.5" />
          )}
          <span>Apply</span>
        </button>
      </form>
    </section>
  );
}
