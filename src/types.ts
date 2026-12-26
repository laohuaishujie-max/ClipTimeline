export type ClipType = "video" | "image" | "file" | "link" | "text";

export interface Clip {
  id: number;
  clip_type: ClipType;
  title: string;
  content: string;
  source_app: string;
  domain: string | null;
  file_ext: string | null;
  meta_info: string | null;
  thumb_path: string | null;
  created_at: number;
}

export interface TrackDef {
  id: ClipType;
  label: string;
  en: string;
  color: string;
  soft: string;
}

export const TRACKS: TrackDef[] = [
  { id: "video", label: "视频", en: "VIDEO", color: "#f43f5e", soft: "rgba(244, 63, 94, 0.16)" },
  { id: "image", label: "图片", en: "IMG", color: "#38bdf8", soft: "rgba(56, 189, 248, 0.16)" },
  { id: "file",  label: "文件", en: "FILE", color: "#f59e0b", soft: "rgba(245, 158, 11, 0.16)" },
  { id: "link",  label: "链接", en: "LINK", color: "#a78bfa", soft: "rgba(167, 139, 250, 0.16)" },
  { id: "text",  label: "文字", en: "TEXT", color: "#34d399", soft: "rgba(52, 211, 153, 0.15)" }
];
