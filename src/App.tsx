import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Clip, ClipType, TRACKS } from "./types";

const GUIDE_STEPS = [
  {
    title: "它就像剪贴板的「录像时间轴」",
    desc: "你在 Windows 里 Ctrl + C 复制过的文字、链接、图片、视频、文件，都会在后台自动留存下来，按时间分成 5 条轨道，再也不怕被新内容覆盖。",
    tip: "关掉窗口不会退出，而是静默缩到右下角系统托盘，占用极低内存。"
  },
  {
    title: "3 秒找回历史素材",
    desc: "随时按下全局快捷键呼出面板；悬停任意片段上方监视器立刻预览，图片支持滚轮放大缩小和拖拽平移；双击或按 Ctrl+C/V 即可写回剪贴板。",
    tip: "在「⚙ 设置」里可以随时修改全局呼出快捷键和开启开机自启。"
  },
  {
    title: "两个提效小功能",
    desc: "① 连续复制：选中片段按 Q 加入队列（队列栏会自动展开），按顺序逐条复制粘贴。\n② 一次性模式：复制后自动恢复上一条剪贴板内容。",
    tip: "已内置隐私黑名单，会自动跳过 1Password / Bitwarden / KeePass 等密码软件。"
  }
];

const THEMES = [
  { id: "spacegray", label: "深空灰", swatch: "#1e1e20", defaultAccent: "#0a84ff", dark: true,  rgb: [30, 30, 32] },
  { id: "titanium",  label: "钛金属", swatch: "#22211f", defaultAccent: "#b4a794", dark: true,  rgb: [34, 33, 31] },
  { id: "silver",    label: "银雾白", swatch: "#f5f5f7", defaultAccent: "#007aff", dark: false, rgb: [255, 255, 255] },
  { id: "midnight",  label: "午夜蓝", swatch: "#141b29", defaultAccent: "#5e9eff", dark: true,  rgb: [20, 27, 41] },
  { id: "sage",      label: "鼠尾草", swatch: "#1b211e", defaultAccent: "#6fcf97", dark: true,  rgb: [27, 33, 30] }
] as const;

function TrackIcon({ type, color }: { type: ClipType; color: string }) {
  const props = {
    className: "icon-svg",
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: color,
    strokeWidth: 1.9,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const
  };
  if (type === "video") {
    return (
      <svg {...props}>
        <rect x="3" y="5" width="14" height="14" rx="2" />
        <path d="M17 9l4-2v10l-4-2z" />
      </svg>
    );
  }
  if (type === "image") {
    return (
      <svg {...props}>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <circle cx="8.5" cy="9.5" r="1.5" />
        <path d="M21 15l-5-5L5 20" />
      </svg>
    );
  }
  if (type === "file") {
    return (
      <svg {...props}>
        <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
        <path d="M14 3v5h5" />
      </svg>
    );
  }
  if (type === "link") {
    return (
      <svg {...props}>
        <path d="M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07L11 4.93" />
        <path d="M14 11a5 5 0 0 0-7.07 0L4.1 13.83a5 5 0 0 0 7.07 7.07L13 19.07" />
      </svg>
    );
  }
  return (
    <svg {...props}>
      <path d="M4 6h16M4 12h16M4 18h10" />
    </svg>
  );
}

function fmtClock(ts: number) {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export default function App() {
  const [clips, setClips] = useState<Clip[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [multiSelected, setMultiSelected] = useState<Set<number>>(new Set());
  const [marquee, setMarquee] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const marqueeRef = useRef<{ active: boolean; x1: number; y1: number; x2: number; y2: number }>({
    active: false, x1: 0, y1: 0, x2: 0, y2: 0
  });
  const [hoveredId, setHoveredId] = useState<number | null>(null);
  const [playheadTime, setPlayheadTime] = useState<number>(Date.now());
  const [queue, setQueue] = useState<number[]>([]);
  const [queueOpen, setQueueOpen] = useState(false);
  const [soloTrack, setSoloTrack] = useState<ClipType | null>(null);
  const [mutedTracks, setMutedTracks] = useState<Set<ClipType>>(new Set());
  const [rangeKey, setRangeKey] = useState<"5m" | "1h" | "today" | "all">("all");
  const [search, setSearch] = useState("");
  const [oneTimeMode, setOneTimeMode] = useState(false);
  const [autostart, setAutostart] = useState(false);
  const [uniformLayout, setUniformLayout] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem("cliptimeline_uniform_layout");
      return saved === null ? true : saved === "1";
    } catch {
      return true;
    }
  });
  const uniformLayoutRef = useRef(uniformLayout);
  useEffect(() => { uniformLayoutRef.current = uniformLayout; }, [uniformLayout]);
  const [theme, setTheme] = useState<string>(() => {
    try { return localStorage.getItem("cliptimeline_theme") || "spacegray"; } catch { return "spacegray"; }
  });
  const [accentColor, setAccentColor] = useState<string>(() => {
    try { return localStorage.getItem("cliptimeline_accent") || "#0a84ff"; } catch { return "#0a84ff"; }
  });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.setProperty("--accent", accentColor);
    const meta = THEMES.find((t) => t.id === theme) || THEMES[0];
    invoke("set_titlebar_theme", {
      dark: meta.dark,
      r: meta.rgb[0],
      g: meta.rgb[1],
      b: meta.rgb[2]
    }).catch(() => {});
    try {
      localStorage.setItem("cliptimeline_theme", theme);
      localStorage.setItem("cliptimeline_accent", accentColor);
    } catch {
      // ignore
    }
  }, [theme, accentColor]);
  const [zoom, setZoom] = useState(1.0);
  const [toast, setToast] = useState<string | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideIdx, setGuideIdx] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [shortcut, setShortcut] = useState("Alt+V");
  const [shortcutDraft, setShortcutDraft] = useState("Alt+V");
  const [imageCache, setImageCache] = useState<Record<string, string>>({});
  const [monZoom, setMonZoom] = useState(1.0);
  const [monPan, setMonPan] = useState({ x: 0, y: 0 });
  const monDragRef = useRef<{ active: boolean; sx: number; sy: number; ox: number; oy: number }>({
    active: false, sx: 0, sy: 0, ox: 0, oy: 0
  });

  const vpRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const scrubbingRef = useRef(false);
  const middlePanRef = useRef<{ active: boolean; startX: number; scrollLeft: number }>({
    active: false, startX: 0, scrollLeft: 0
  });
  const [middlePanning, setMiddlePanning] = useState(false);
  const toastTimer = useRef<number | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2200);
  };

  const loadImages = async (list: Clip[]) => {
    const missing = list.filter(
      (c) => c.clip_type === "image" && c.thumb_path && !imageCache[c.thumb_path]
    );
    for (const c of missing) {
      try {
        const dataUrl = await invoke<string>("read_image_data_url", { path: c.thumb_path });
        setImageCache((prev) => ({ ...prev, [c.thumb_path!]: dataUrl }));
      } catch {
        // ignore unreadable image
      }
    }
  };

  useEffect(() => {
    invoke<Clip[]>("get_clips", { limit: 500 })
      .then((list) => {
        setClips(list);
        if (list.length > 0) {
          const last = list[list.length - 1];
          setSelectedId(last.id);
          setPlayheadTime(last.created_at);
        }
        loadImages(list);
      })
      .catch(() => {});

    invoke<boolean>("get_autostart").then(setAutostart).catch(() => {});
    invoke<string>("get_global_shortcut")
      .then((s) => {
        if (s) {
          setShortcut(s);
          setShortcutDraft(s);
        }
      })
      .catch(() => {});

    const unlistenPromise = listen<Clip>("clip-added", (ev) => {
      const incoming = ev.payload;
      setClips((prev) => (prev.some((c) => c.id === incoming.id) ? prev : [...prev, incoming]));
      setSelectedId(incoming.id);
      setPlayheadTime(incoming.created_at);
      if (incoming.clip_type === "image" && incoming.thumb_path) loadImages([incoming]);
      if (uniformLayoutRef.current && vpRef.current) vpRef.current.scrollLeft = 0;
    });

    try {
      if (!localStorage.getItem("cliptimeline_guide_seen")) setGuideOpen(true);
    } catch {
      // ignore
    }

    return () => {
      unlistenPromise.then((fn) => fn());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isTrackVisible = (id: ClipType) =>
    soloTrack ? id === soloTrack : !mutedTracks.has(id);

  const bounds = useMemo(() => {
    const now = Date.now() + 30_000;
    if (clips.length === 0) return { start: now - 3600_000, end: now };
    const maxT = Math.max(now, ...clips.map((c) => c.created_at + 15_000));
    const minT = Math.min(...clips.map((c) => c.created_at));
    let start = minT - 60_000;
    if (rangeKey === "5m") start = maxT - 5 * 60_000;
    else if (rangeKey === "1h") start = maxT - 60 * 60_000;
    else if (rangeKey === "today") start = maxT - 12 * 60 * 60_000;
    return { start: Math.min(start, maxT - 60_000), end: maxT };
  }, [clips, rangeKey]);

  const visibleClips = useMemo(() => {
    const q = search.trim().toLowerCase();
    return clips
      .filter((c) => c.created_at >= bounds.start && c.created_at <= bounds.end)
      .filter((c) => {
        if (!q) return true;
        return (
          c.title.toLowerCase().includes(q) ||
          c.content.toLowerCase().includes(q) ||
          c.source_app.toLowerCase().includes(q)
        );
      });
  }, [clips, bounds, search]);

  const activeClip = useMemo(() => {
    if (hoveredId != null) return clips.find((c) => c.id === hoveredId) ?? null;
    return clips.find((c) => c.id === selectedId) ?? null;
  }, [clips, hoveredId, selectedId]);

  useEffect(() => {
    setMonZoom(1.0);
    setMonPan({ x: 0, y: 0 });
  }, [activeClip?.id]);

  const vpWidth = vpRef.current?.clientWidth || 900;
  const maxLaneCount = useMemo(() => {
    if (!uniformLayout) return 0;
    let max = 0;
    for (const t of TRACKS) {
      const cnt = visibleClips.filter((c) => c.clip_type === t.id).length;
      if (cnt > max) max = cnt;
    }
    return max;
  }, [uniformLayout, visibleClips]);

  const uniformCardW = Math.round(Math.max(108, Math.min(340, 152 * (0.55 + zoom * 0.45))));
  const laneHeight = Math.round(Math.max(38, Math.min(82, 42 + zoom * 9)));
  const uniformGap = Math.max(4, Math.round(6 + zoom * 1.5));
  const canvasWidth = uniformLayout
    ? Math.max(vpWidth, 32 + maxLaneCount * (uniformCardW + uniformGap) + 32)
    : Math.max(vpWidth, Math.round(vpWidth * zoom));

  const timeToX = (t: number) => {
    const pad = 24;
    const span = Math.max(1, bounds.end - bounds.start);
    return pad + ((t - bounds.start) / span) * (canvasWidth - pad * 2);
  };

  const xToTime = (x: number) => {
    const pad = 24;
    const ratio = Math.min(1, Math.max(0, (x - pad) / Math.max(1, canvasWidth - pad * 2)));
    return bounds.start + ratio * (bounds.end - bounds.start);
  };

  const copyClip = async (id: number) => {
    try {
      const msg = await invoke<string>("copy_clip_to_clipboard", { id, oneTime: oneTimeMode });
      showToast(msg);
    } catch (e) {
      showToast(`复制失败：${String(e)}`);
    }
  };

  const deleteClip = async (id: number) => {
    try {
      await invoke("delete_clip", { id });
      setClips((prev) => {
        const idx = prev.findIndex((c) => c.id === id);
        const next = prev.filter((c) => c.id !== id);
        if (selectedId === id) {
          const fallback = next[Math.min(idx, next.length - 1)] ?? null;
          setSelectedId(fallback ? fallback.id : null);
          if (fallback) setPlayheadTime(fallback.created_at);
        }
        return next;
      });
      setQueue((prev) => prev.filter((q) => q !== id));
      showToast("已删除该片段");
    } catch (e) {
      showToast(`删除失败：${String(e)}`);
    }
  };

  const deleteSelectedBatch = async () => {
    const ids = Array.from(multiSelected);
    if (ids.length === 0) return;
    try {
      const removed = await invoke<number>("delete_clips_batch", { ids });
      const idSet = new Set(ids);
      setClips((prev) => prev.filter((c) => !idSet.has(c.id)));
      setQueue((prev) => prev.filter((q) => !idSet.has(q)));
      if (selectedId != null && idSet.has(selectedId)) setSelectedId(null);
      setMultiSelected(new Set());
      showToast(`已批量删除 ${removed} 条片段`);
    } catch (e) {
      showToast(`批量删除失败：${String(e)}`);
    }
  };

  const openLocation = async (path: string) => {
    try {
      await invoke("open_file_location", { path });
    } catch (e) {
      showToast(`无法打开位置：${String(e)}`);
    }
  };

  const clearAll = async () => {
    try {
      await invoke("clear_all_clips");
      setClips([]);
      setQueue([]);
      setSelectedId(null);
      setSettingsOpen(false);
      showToast("已清空全部历史记录");
    } catch (e) {
      showToast(`清空失败：${String(e)}`);
    }
  };

  const toggleQueue = (id: number) => {
    setQueue((prev) => {
      if (prev.includes(id)) {
        showToast("已移出连续复制队列");
        return prev.filter((x) => x !== id);
      }
      setQueueOpen(true);
      showToast(`已加入队列 #${prev.length + 1}`);
      return [...prev, id];
    });
  };

  const copyNextInQueue = async () => {
    if (queue.length === 0) return;
    const [nextId, ...rest] = queue;
    setQueue(rest);
    setSelectedId(nextId);
    const target = clips.find((c) => c.id === nextId);
    if (target) setPlayheadTime(target.created_at);
    await copyClip(nextId);
  };

  const stepClip = (delta: number) => {
    const list = visibleClips.filter((c) => isTrackVisible(c.clip_type));
    if (list.length === 0) return;
    const idx = list.findIndex((c) => c.id === selectedId);
    const nextIdx =
      idx < 0
        ? delta > 0 ? 0 : list.length - 1
        : Math.max(0, Math.min(list.length - 1, idx + delta));
    setSelectedId(list[nextIdx].id);
    setPlayheadTime(list[nextIdx].created_at);
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (settingsOpen) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === "ArrowLeft") { e.preventDefault(); stepClip(-1); }
      else if (e.key === "ArrowRight") { e.preventDefault(); stepClip(1); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        const allIds = visibleClips.filter((c) => isTrackVisible(c.clip_type)).map((c) => c.id);
        if (allIds.length > 0) {
          setMultiSelected(new Set(allIds));
          showToast(`已全选 ${allIds.length} 条片段`);
        }
      } else if (
        (e.key === "Enter" ||
          ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === "c" || e.key.toLowerCase() === "v"))) &&
        selectedId != null
      ) {
        e.preventDefault();
        copyClip(selectedId);
      } else if ((e.key === "Delete" || e.key === "Backspace")) {
        if (multiSelected.size > 0) {
          e.preventDefault();
          deleteSelectedBatch();
        } else if (selectedId != null) {
          e.preventDefault();
          deleteClip(selectedId);
        }
      } else if (e.key.toLowerCase() === "q" && selectedId != null) {
        toggleQueue(selectedId);
      } else if (e.key === "Escape") {
        setGuideOpen(false);
        setSettingsOpen(false);
        setSoloTrack(null);
        setMultiSelected(new Set());
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const handleRulerScrub = (clientX: number) => {
    if (!canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const t = xToTime(clientX - rect.left);
    setPlayheadTime(t);
    const list = visibleClips.filter((c) => isTrackVisible(c.clip_type));
    if (list.length > 0) {
      const nearest = list.reduce((a, b) =>
        Math.abs(a.created_at - t) <= Math.abs(b.created_at - t) ? a : b
      );
      setSelectedId(nearest.id);
    }
  };

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (middlePanRef.current.active && vpRef.current) {
        const dx = e.clientX - middlePanRef.current.startX;
        vpRef.current.scrollLeft = middlePanRef.current.scrollLeft - dx;
        return;
      }
      if (scrubbingRef.current) handleRulerScrub(e.clientX);
      if (marqueeRef.current.active && canvasRef.current) {
        const rect = canvasRef.current.getBoundingClientRect();
        const x2 = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
        const y2 = Math.max(28, Math.min(rect.height, e.clientY - rect.top));
        marqueeRef.current = { ...marqueeRef.current, x2, y2 };
        setMarquee({ x1: marqueeRef.current.x1, y1: marqueeRef.current.y1, x2, y2 });

        // Compute intersecting clip blocks in real time
        const left = Math.min(marqueeRef.current.x1, x2);
        const right = Math.max(marqueeRef.current.x1, x2);
        const top = Math.min(marqueeRef.current.y1, y2);
        const bottom = Math.max(marqueeRef.current.y1, y2);

        const hitIds = new Set<number>();
        canvasRef.current.querySelectorAll<HTMLElement>(".clip[data-clip-id]").forEach((el) => {
          const er = el.getBoundingClientRect();
          const elL = er.left - rect.left;
          const elR = er.right - rect.left;
          const elT = er.top - rect.top;
          const elB = er.bottom - rect.top;
          if (elR >= left && elL <= right && elB >= top && elT <= bottom) {
            const id = Number(el.dataset.clipId);
            if (!Number.isNaN(id)) hitIds.add(id);
          }
        });
        setMultiSelected(hitIds);
      }
    };
    const onUp = () => {
      scrubbingRef.current = false;
      if (middlePanRef.current.active) {
        middlePanRef.current.active = false;
        setMiddlePanning(false);
      }
      if (marqueeRef.current.active) {
        marqueeRef.current.active = false;
        setMarquee(null);
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  });

  const ticks = useMemo(() => {
    const spanSec = (bounds.end - bounds.start) / 1000;
    const approx = Math.max(5, Math.floor(canvasWidth / 115));
    const raw = spanSec / approx;
    const nice = [15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
    const stepMs = (nice.find((s) => s >= raw) || 7200) * 1000;
    const first = Math.ceil(bounds.start / stepMs) * stepMs;
    const arr: { t: number; major: boolean }[] = [];
    for (let t = first; t <= bounds.end; t += stepMs) {
      arr.push({ t, major: true });
      if (t + stepMs / 2 <= bounds.end) arr.push({ t: t + stepMs / 2, major: false });
    }
    return arr;
  }, [bounds, canvasWidth]);

  const closeGuide = (persist: boolean) => {
    setGuideOpen(false);
    if (persist) {
      try { localStorage.setItem("cliptimeline_guide_seen", "1"); } catch {}
    }
  };

  return (
    <div className="app-shell">
      {/* Clean Minimal Top Bar */}
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <span /><span /><span /><span />
          </div>
          <div>
            <span className="brand-name">ClipTimeline</span>
            <span className="brand-sub">剪贴板时光机</span>
          </div>
        </div>

        <div className="search-wrap">
          <svg className="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="11" cy="11" r="7" />
            <path d="M20 20l-3.5-3.5" />
          </svg>
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索文字、链接、文件名或来源软件..."
          />
          {search && (
            <button className="icon-btn" onClick={() => setSearch("")} style={{ width: 20, height: 20 }}>×</button>
          )}
        </div>

        <div className="toolbar-group">
          <div className="segmented">
            {(["5m", "1h", "today", "all"] as const).map((k) => (
              <button
                key={k}
                className={rangeKey === k ? "active" : ""}
                onClick={() => setRangeKey(k)}
              >
                {k === "today" ? "今天" : k === "all" ? "全部" : k}
              </button>
            ))}
          </div>

          <button
            className={`pill-btn amber ${oneTimeMode ? "active" : ""}`}
            onClick={() => {
              setOneTimeMode((v) => !v);
              showToast(!oneTimeMode ? "已开启一次性模式" : "已关闭一次性模式");
            }}
            title="复制后自动恢复上一条剪贴板"
          >
            <span className="dot" />
            一次性
          </button>

          <button
            className={`pill-btn ${queueOpen ? "active" : ""}`}
            onClick={() => setQueueOpen((v) => !v)}
            title="展开 / 收起连续复制队列"
          >
            队列
            <span className="badge-count">{queue.length}</span>
          </button>

          <button
            className="icon-btn"
            onClick={() => { setShortcutDraft(shortcut); setSettingsOpen(true); }}
            title="设置（快捷键 / 开机自启 / 指引）"
          >
            <svg className="icon-svg" style={{ width: 16, height: 16 }} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h0a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h0a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </button>
        </div>
      </header>

      {/* Upper Stage (Queue collapses cleanly when closed!) */}
      <main className={`upper-stage ${queueOpen ? "with-queue" : ""}`}>
        <section className="monitor-panel">
          <div className="panel-header">
            <div className="panel-title">
              <span className={`status-led ${hoveredId != null ? "hover" : ""}`} />
              <span>监视器预览</span>
              {activeClip && <span className="mono-dim">{fmtClock(activeClip.created_at)}</span>}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {activeClip?.clip_type === "image" && (
                <button
                  className="ghost-btn mono-dim"
                  onClick={() => { setMonZoom(1.0); setMonPan({ x: 0, y: 0 }); }}
                  title="滚轮缩放，拖拽平移，双击重置"
                >
                  {Math.round(monZoom * 100)}%{monZoom > 1.01 ? " 重置" : ""}
                </button>
              )}
              <span className="tag">{hoveredId != null ? "悬停预览" : "播放头"}</span>
            </div>
          </div>

          <div className="monitor-body">
            {!activeClip ? (
              <div className="empty-state">
                <div>还没有剪贴板记录</div>
                <div>在任意软件里按 <kbd>Ctrl</kbd> + <kbd>C</kbd> 复制文字、链接、图片或视频，这里会自动出现</div>
              </div>
            ) : (
              <div className="preview-card" key={activeClip.id}>
                {activeClip.clip_type === "image" ? (
                  <div
                    className="preview-stage preview-zoomable"
                    style={{ cursor: monZoom > 1.01 ? "grab" : "zoom-in" }}
                    onWheel={(e) => {
                      e.preventDefault();
                      setMonZoom((z) => {
                        const next = Math.max(1.0, Math.min(5.0, z * (e.deltaY < 0 ? 1.18 : 0.85)));
                        if (next <= 1.01) setMonPan({ x: 0, y: 0 });
                        return next;
                      });
                    }}
                    onDoubleClick={() => { setMonZoom(1.0); setMonPan({ x: 0, y: 0 }); }}
                    onMouseDown={(e) => {
                      if (monZoom <= 1.01) return;
                      monDragRef.current = { active: true, sx: e.clientX, sy: e.clientY, ox: monPan.x, oy: monPan.y };
                    }}
                    onMouseMove={(e) => {
                      if (!monDragRef.current.active) return;
                      setMonPan({
                        x: monDragRef.current.ox + (e.clientX - monDragRef.current.sx),
                        y: monDragRef.current.oy + (e.clientY - monDragRef.current.sy)
                      });
                    }}
                    onMouseUp={() => { monDragRef.current.active = false; }}
                    onMouseLeave={() => { monDragRef.current.active = false; }}
                  >
                    {activeClip.thumb_path && imageCache[activeClip.thumb_path] ? (
                      <img
                        src={imageCache[activeClip.thumb_path]}
                        alt={activeClip.title}
                        draggable={false}
                        style={{
                          transform: `translate(${monPan.x}px, ${monPan.y}px) scale(${monZoom})`,
                          transformOrigin: "center center"
                        }}
                      />
                    ) : (
                      <span className="mono-dim">加载图片中…</span>
                    )}
                  </div>
                ) : activeClip.clip_type === "video" ? (
                  <div className="preview-stage preview-link">
                    <span className="link-domain" style={{ color: "#fda4af", background: "rgba(244, 63, 94, 0.14)", borderColor: "rgba(244, 63, 94, 0.28)" }}>
                      {activeClip.file_ext || "VIDEO"}
                    </span>
                    <div style={{ fontWeight: 600, fontSize: 16 }}>{activeClip.title}</div>
                    <div className="mono-dim" style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", maxHeight: 110, overflow: "auto" }}>
                      {activeClip.content}
                    </div>
                  </div>
                ) : activeClip.clip_type === "file" ? (
                  <div className="preview-stage preview-link">
                    <span className="link-domain" style={{ color: "#fbbf24", background: "rgba(245, 158, 11, 0.14)", borderColor: "rgba(245, 158, 11, 0.28)" }}>
                      {activeClip.file_ext || "FILE"}
                    </span>
                    <div style={{ fontWeight: 600, fontSize: 16 }}>{activeClip.title}</div>
                    <div className="mono-dim" style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", maxHeight: 110, overflow: "auto" }}>
                      {activeClip.content}
                    </div>
                  </div>
                ) : activeClip.clip_type === "link" ? (
                  <div className="preview-stage preview-link">
                    <span className="link-domain">{activeClip.domain || "LINK"}</span>
                    <div style={{ fontWeight: 600, fontSize: 16 }}>{activeClip.title}</div>
                    <div className="mono-dim" style={{ wordBreak: "break-all" }}>{activeClip.content}</div>
                  </div>
                ) : (
                  <div className="preview-stage preview-text">
                    <pre>{activeClip.content}</pre>
                  </div>
                )}

                <div className="preview-info">
                  <div>
                    <div
                      className="tag"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        marginBottom: 10,
                        color: TRACKS.find((t) => t.id === activeClip.clip_type)?.color,
                        borderColor: `${TRACKS.find((t) => t.id === activeClip.clip_type)?.color}44`
                      }}
                    >
                      <TrackIcon
                        type={activeClip.clip_type}
                        color={TRACKS.find((t) => t.id === activeClip.clip_type)?.color || "#94a3b8"}
                      />
                      {TRACKS.find((t) => t.id === activeClip.clip_type)?.label}
                    </div>
                    <h3>{activeClip.title}</h3>
                    <dl className="meta-grid">
                      <dt>来源</dt>
                      <dd>{activeClip.source_app}</dd>
                      <dt>时间</dt>
                      <dd>{fmtClock(activeClip.created_at)}</dd>
                      {activeClip.meta_info && (
                        <>
                          <dt>信息</dt>
                          <dd>{activeClip.meta_info}</dd>
                        </>
                      )}
                    </dl>
                  </div>
                  <div className="preview-actions">
                    <button className="primary-btn" onClick={() => copyClip(activeClip.id)}>
                      复制
                    </button>
                    <button className="ghost-btn" onClick={() => toggleQueue(activeClip.id)}>
                      {queue.includes(activeClip.id) ? "移出队列" : "队列 (Q)"}
                    </button>
                    {(activeClip.clip_type === "file" ||
                      activeClip.clip_type === "video" ||
                      activeClip.clip_type === "image") && (
                      <button className="ghost-btn" onClick={() => openLocation(activeClip.content)}>
                        打开位置
                      </button>
                    )}
                    <button
                      className="ghost-btn danger-btn"
                      onClick={() => deleteClip(activeClip.id)}
                      title="删除 (Delete)"
                    >
                      删除
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </section>

        {queueOpen && (
          <aside className="queue-panel">
            <div className="panel-header">
              <span className="panel-title">连续复制队列 ({queue.length})</span>
              <button className="icon-btn" onClick={() => setQueueOpen(false)} title="收起队列">×</button>
            </div>
            <div className="queue-body">
              <button className="primary-btn" disabled={queue.length === 0} onClick={copyNextInQueue}>
                复制下一条
              </button>
              <div className="queue-list">
                {queue.length === 0 ? (
                  <div className="empty-state">
                    选中片段按 <kbd>Q</kbd> 加入队列<br />按顺序依次复制粘贴
                  </div>
                ) : (
                  queue.map((id, i) => {
                    const c = clips.find((x) => x.id === id);
                    if (!c) return null;
                    return (
                      <div
                        key={id}
                        className="queue-item"
                        onClick={() => { setSelectedId(id); setPlayheadTime(c.created_at); }}
                      >
                        <span className="queue-idx">{i + 1}</span>
                        <span className="queue-title">{c.title}</span>
                        <button
                          className="icon-btn"
                          style={{ width: 22, height: 22 }}
                          onClick={(e) => {
                            e.stopPropagation();
                            setQueue((prev) => prev.filter((x) => x !== id));
                          }}
                        >
                          ×
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </aside>
        )}
      </main>

      {/* Bottom Multi-Track Timeline */}
      <section className="timeline-dock">
        <div className="timeline-toolbar">
          <div className="tl-group">
            <strong style={{ fontSize: 12 }}>时间轴</strong>
            <span className="mono-dim">{visibleClips.length} 条</span>
            <button
              className={`pill-btn ${uniformLayout ? "active" : ""}`}
              style={{ height: 24, padding: "0 8px", fontSize: 11 }}
              onClick={() => {
                setUniformLayout((v) => {
                  const next = !v;
                  try { localStorage.setItem("cliptimeline_uniform_layout", next ? "1" : "0"); } catch {}
                  if (next && vpRef.current) vpRef.current.scrollLeft = 0;
                  showToast(next ? "已切换：等宽排列（最新在最左）" : "已切换：真实时间比例");
                  return next;
                });
              }}
            >
              <span className="dot" />
              等宽
            </button>
            <button className="ghost-btn" style={{ padding: "3px 7px" }} onClick={() => stepClip(-1)}>◀</button>
            <button className="ghost-btn" style={{ padding: "3px 7px" }} onClick={() => stepClip(1)}>▶</button>
          </div>

          <div className="tl-group mono-dim">
            {multiSelected.size > 0 && (
              <div className="batch-bar">
                <span className="batch-count">已选 {multiSelected.size} 条</span>
                <button className="batch-del-btn" onClick={deleteSelectedBatch}>
                  批量删除 (Del)
                </button>
                <button className="ghost-btn" style={{ padding: "2px 6px", fontSize: 11 }} onClick={() => setMultiSelected(new Set())}>
                  取消
                </button>
              </div>
            )}
          </div>

          <div className="tl-group">
            <button className="icon-btn" style={{ width: 24, height: 24 }} onClick={() => setZoom((z) => Math.max(0.5, z / 1.25))}>−</button>
            <input
              type="range"
              min={0.5}
              max={4.0}
              step={0.05}
              value={zoom}
              onChange={(e) => setZoom(Number(e.target.value))}
            />
            <button className="icon-btn" style={{ width: 24, height: 24 }} onClick={() => setZoom((z) => Math.min(4.0, z * 1.2))}>+</button>
            <span className="mono-dim zoom-readout">{zoom.toFixed(1)}×</span>
          </div>
        </div>

        <div className="timeline-grid" style={{ ["--lane-h" as string]: `${laneHeight}px` }}>
          <div className="track-headers">
            <div className="ruler-corner">
              <span className="mono-dim">轨道</span>
              {(soloTrack || mutedTracks.size > 0) && (
                <button
                  style={{ fontSize: 10.5, color: "#38bdf8" }}
                  onClick={() => { setSoloTrack(null); setMutedTracks(new Set()); }}
                >
                  重置
                </button>
              )}
            </div>
            {TRACKS.map((t) => {
              const count = visibleClips.filter((c) => c.clip_type === t.id).length;
              return (
                <div
                  key={t.id}
                  className={`track-header ${!isTrackVisible(t.id) ? "muted" : ""}`}
                  style={{ ["--track-color" as string]: t.color }}
                >
                  <div>
                    <div className="track-label-row">
                      <TrackIcon type={t.id} color={t.color} />
                      <span className="track-name">{t.label}</span>
                    </div>
                    <span className="track-count">{t.en} · {count}</span>
                  </div>
                  <div className="track-controls">
                    <button
                      className={`sm-btn ${soloTrack === t.id ? "solo-on" : ""}`}
                      onClick={() => setSoloTrack((s) => (s === t.id ? null : t.id))}
                    >
                      S
                    </button>
                    <button
                      className={`sm-btn ${mutedTracks.has(t.id) ? "mute-on" : ""}`}
                      onClick={() => {
                        setSoloTrack(null);
                        setMutedTracks((prev) => {
                          const next = new Set(prev);
                          if (next.has(t.id)) next.delete(t.id);
                          else next.add(t.id);
                          return next;
                        });
                      }}
                    >
                      M
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          <div
            className="timeline-viewport"
            ref={vpRef}
            style={{ cursor: middlePanning ? "grabbing" : undefined }}
            onMouseDown={(e) => {
              if (e.button === 1 && vpRef.current) {
                e.preventDefault();
                middlePanRef.current = {
                  active: true,
                  startX: e.clientX,
                  scrollLeft: vpRef.current.scrollLeft
                };
                setMiddlePanning(true);
              }
            }}
            onWheel={(e) => {
              if (e.shiftKey && vpRef.current) {
                e.preventDefault();
                vpRef.current.scrollLeft += e.deltaY;
              } else if (Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
                // Plain mouse wheel zooms the entire timeline smoothly!
                e.preventDefault();
                setZoom((z) => {
                  const next = Math.max(0.5, Math.min(4.0, z * (e.deltaY < 0 ? 1.15 : 0.87)));
                  return Number(next.toFixed(2));
                });
              }
            }}
          >
            <div
              className="timeline-canvas"
              ref={canvasRef}
              style={{ width: canvasWidth }}
              onMouseDown={(e) => {
                if (e.button !== 0) return;
                const target = e.target as HTMLElement;
                if (target.closest(".clip") || target.closest(".time-ruler")) return;
                if (!canvasRef.current) return;
                const rect = canvasRef.current.getBoundingClientRect();
                const x1 = e.clientX - rect.left;
                const y1 = Math.max(28, e.clientY - rect.top);
                marqueeRef.current = { active: true, x1, y1, x2: x1, y2: y1 };
                setMarquee({ x1, y1, x2: x1, y2: y1 });
                setMultiSelected(new Set());
              }}
            >
              <div
                className="time-ruler"
                onMouseDown={(e) => {
                  if (uniformLayout) return;
                  scrubbingRef.current = true;
                  handleRulerScrub(e.clientX);
                }}
              >
                {!uniformLayout &&
                  ticks.map((tk, i) => (
                    <div key={i}>
                      <div className={`ruler-tick ${tk.major ? "major" : "minor"}`} style={{ left: timeToX(tk.t) }} />
                      {tk.major && (
                        <div className="ruler-label" style={{ left: timeToX(tk.t) }}>
                          {fmtClock(tk.t).slice(0, 5)}
                        </div>
                      )}
                    </div>
                  ))}
              </div>

              {TRACKS.map((track) => {
                const rawLaneClips = visibleClips.filter((c) => c.clip_type === track.id);
                // In uniform layout, show NEWEST first on the left so all 5 tracks' latest items align at x=0!
                const laneClips = uniformLayout ? [...rawLaneClips].reverse() : rawLaneClips;
                const desired = track.id === "image" ? 172 : 148;
                const positioned = uniformLayout
                  ? laneClips.map((c, idx) => ({ c, x: 16 + idx * (uniformCardW + uniformGap), w: uniformCardW }))
                  : laneClips.map((c) => ({ c, x: Math.max(4, Math.min(canvasWidth - 28, timeToX(c.created_at) - 10)), w: desired }));
                return (
                  <div
                    key={track.id}
                    className={`track-lane ${!isTrackVisible(track.id) ? "muted" : ""}`}
                    onMouseLeave={() => setHoveredId(null)}
                  >
                    {positioned.map(({ c, x, w: itemDesired }, idx) => {
                      const next = positioned[idx + 1];
                      const w = uniformLayout
                        ? itemDesired
                        : Math.min(itemDesired, next ? Math.max(20, next.x - x - 4) : Math.max(20, canvasWidth - x - 4));
                      const qIdx = queue.indexOf(c.id);
                      return (
                        <div
                          key={c.id}
                          data-clip-id={c.id}
                          className={`clip type-${c.clip_type} ${c.id === selectedId ? "selected" : ""} ${multiSelected.has(c.id) ? "multi-selected" : ""} ${w < 68 ? "compact" : ""}`}
                          style={{
                            left: x,
                            width: w,
                            ["--clip-color" as string]: track.color,
                            ["--clip-soft" as string]: track.soft
                          }}
                          title={`${c.title} · ${c.source_app} · ${fmtClock(c.created_at)}`}
                          onClick={(e) => {
                            if (e.ctrlKey || e.metaKey) {
                              setMultiSelected((prev) => {
                                const next = new Set(prev);
                                if (next.has(c.id)) next.delete(c.id);
                                else next.add(c.id);
                                return next;
                              });
                              return;
                            }
                            setMultiSelected(new Set());
                            setSelectedId(c.id);
                            setPlayheadTime(c.created_at);
                          }}
                          onDoubleClick={() => copyClip(c.id)}
                          onMouseEnter={() => setHoveredId(c.id)}
                        >
                          {c.clip_type === "image" && w >= 42 && c.thumb_path && imageCache[c.thumb_path] && (
                            <div className="clip-thumb">
                              <img src={imageCache[c.thumb_path]} alt="" />
                            </div>
                          )}
                          <div className="clip-body">
                            <div className="clip-title">{c.title}</div>
                            <div className="clip-meta">
                              {c.source_app} · {fmtClock(c.created_at).slice(0, 5)}
                            </div>
                          </div>
                          {qIdx >= 0 && <span className="clip-q-badge">{qIdx + 1}</span>}
                        </div>
                      );
                    })}
                  </div>
                );
              })}

              {!uniformLayout && (
                <div className="playhead" style={{ left: timeToX(playheadTime) }}>
                  <div className="playhead-handle" />
                  <div className="playhead-line" />
                </div>
              )}

              {marquee && (
                <div
                  className="marquee-box"
                  style={{
                    left: Math.min(marquee.x1, marquee.x2),
                    top: Math.min(marquee.y1, marquee.y2),
                    width: Math.abs(marquee.x2 - marquee.x1),
                    height: Math.abs(marquee.y2 - marquee.y1)
                  }}
                />
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Status Bar */}
      <footer className="statusbar">
        <div>
          <span className="live-dot" />
          后台监听中 · 关闭窗口自动缩至系统托盘
        </div>
        <div>
          呼出快捷键：<kbd>{shortcut}</kbd> · SQLite 本地存储 · 自动保留 7 天
        </div>
      </footer>

      {/* Unified Settings Modal */}
      {settingsOpen && (
        <div className="modal-backdrop" onClick={() => setSettingsOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <span>设置</span>
              <button className="icon-btn" onClick={() => setSettingsOpen(false)}>×</button>
            </div>
            <div className="modal-body">
              <div className="settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div>
                    <div className="settings-row-title">界面配色</div>
                    <div className="settings-row-desc">切换背景主题或自定义强调色</div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span className="mono-dim">强调色</span>
                    <input
                      type="color"
                      className="color-picker-input"
                      value={accentColor}
                      onChange={(e) => setAccentColor(e.target.value)}
                      title="自定义强调色"
                    />
                  </div>
                </div>
                <div className="theme-swatches">
                  {THEMES.map((th) => (
                    <button
                      key={th.id}
                      className={`theme-chip ${theme === th.id ? "active" : ""}`}
                      onClick={() => {
                        setTheme(th.id);
                        setAccentColor(th.defaultAccent);
                      }}
                    >
                      <span className="theme-swatch-dot" style={{ background: th.swatch }} />
                      {th.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="settings-row">
                <div>
                  <div className="settings-row-title">开机自启</div>
                  <div className="settings-row-desc">Windows 登录后自动在后台托盘静默运行</div>
                </div>
                <button
                  className={`pill-btn ${autostart ? "active" : ""}`}
                  onClick={async () => {
                    const next = !autostart;
                    try {
                      await invoke("set_autostart", { enabled: next });
                      setAutostart(next);
                      showToast(next ? "已开启开机自启" : "已关闭开机自启");
                    } catch (e) {
                      showToast(`设置失败：${String(e)}`);
                    }
                  }}
                >
                  <span className="dot" />
                  {autostart ? "已开启" : "已关闭"}
                </button>
              </div>

              <div className="settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 10 }}>
                <div>
                  <div className="settings-row-title">全局呼出快捷键</div>
                  <div className="settings-row-desc">点击输入框后直接按下新的组合键（如 Ctrl+Shift+V、Alt+Q）</div>
                </div>
                <input
                  readOnly
                  className="shortcut-box"
                  value={shortcutDraft}
                  onKeyDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) return;
                    const mods: string[] = [];
                    if (e.ctrlKey) mods.push("Ctrl");
                    if (e.altKey) mods.push("Alt");
                    if (e.shiftKey) mods.push("Shift");
                    if (mods.length === 0) {
                      showToast("请至少搭配 Ctrl / Alt / Shift 之一");
                      return;
                    }
                    const key = e.key === " " ? "Space" : e.key.length === 1 ? e.key.toUpperCase() : e.key;
                    setShortcutDraft([...mods, key].join("+"));
                  }}
                />
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <button className="ghost-btn" onClick={() => setShortcutDraft("Alt+V")}>恢复默认</button>
                  <button
                    className="primary-btn"
                    onClick={async () => {
                      try {
                        const saved = await invoke<string>("update_global_shortcut", { shortcut: shortcutDraft });
                        setShortcut(saved);
                        showToast(`已更新呼出快捷键为 ${saved}`);
                      } catch (err) {
                        showToast(String(err));
                      }
                    }}
                  >
                    保存快捷键
                  </button>
                </div>
              </div>

              <div className="settings-row">
                <div>
                  <div className="settings-row-title">新手指引</div>
                  <div className="settings-row-desc">重新查看功能说明与快捷操作提示</div>
                </div>
                <button className="ghost-btn" onClick={() => { setSettingsOpen(false); setGuideIdx(0); setGuideOpen(true); }}>
                  查看指引
                </button>
              </div>

              <div className="settings-row">
                <div>
                  <div className="settings-row-title">清空全部历史记录</div>
                  <div className="settings-row-desc">删除本地 SQLite 记录与缓存截图（不影响外部原文件）</div>
                </div>
                <button className="ghost-btn danger-btn" onClick={clearAll}>
                  清空
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Onboarding Guide */}
      {guideOpen && (
        <div className="modal-backdrop" onClick={() => closeGuide(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <span>欢迎使用 ClipTimeline · 新手指引</span>
              <button className="icon-btn" onClick={() => closeGuide(false)}>×</button>
            </div>
            <div className="modal-body">
              <div className="guide-dots">
                {GUIDE_STEPS.map((_, i) => (
                  <span key={i} className={`guide-dot ${i <= guideIdx ? "active" : ""}`} />
                ))}
              </div>
              <div>
                <div className="guide-title">{GUIDE_STEPS[guideIdx].title}</div>
                <div className="guide-desc">{GUIDE_STEPS[guideIdx].desc}</div>
              </div>
              <div className="guide-tip">{GUIDE_STEPS[guideIdx].tip}</div>
              <div className="modal-footer">
                <button className="ghost-btn" onClick={() => closeGuide(true)}>不再提示</button>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="ghost-btn" disabled={guideIdx === 0} onClick={() => setGuideIdx((i) => Math.max(0, i - 1))}>
                    上一步
                  </button>
                  <button
                    className="primary-btn"
                    onClick={() => {
                      if (guideIdx < GUIDE_STEPS.length - 1) setGuideIdx((i) => i + 1);
                      else closeGuide(true);
                    }}
                  >
                    {guideIdx === GUIDE_STEPS.length - 1 ? "开始使用" : "下一步"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
