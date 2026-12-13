import type { FetchAssetsOptions, VideoRef } from "../types.js";

export interface MediaFetchResult {
  videoPath?: string;
  audioPath?: string;
  /** audioPath 已经是 16 kHz 单声道 PCM WAV，调用方可直接交给 ASR，不必再转一次 */
  audioReady?: boolean;
  subtitleText?: string;
  subtitlePath?: string;
  keyframePaths?: string[];
  /** 文章/图文正文纯文本（微信公众号、B 站动态/专栏、抖音长文/图文）；存在时 pipeline 会跳过 ASR/ffmpeg */
  articleText?: string;
  articlePath?: string;
  articleHtmlPath?: string;
  /** 原始 Markdown（抖音长文） */
  articleSourcePath?: string;
  /** 平台原始结构化内容 JSON（抖音 article_info） */
  articleJsonPath?: string;
  /** 正文图片（由 wantKeyframes 控制是否下载） */
  imagePaths?: string[];
  /** 适配器附带的提示，由 pipeline 合并进 manifest.notes */
  notes?: string[];
  storyboardError?: string;
}

export interface PlatformAdapter {
  readonly platform: string;
  /** 是否支持复用已登录 Chrome 调用抖音官方 AI 总结（目前只有真实抖音适配器） */
  readonly supportsDouyinAiSummary?: boolean;
  /** 是否支持通过浏览器向点点 AI 发送笔记 ID 获取分析 */
  readonly supportsDiandianSummary?: boolean;
  canHandle(input: string): boolean;
  resolve(input: string): Promise<VideoRef>;
  fetchMedia(
    ref: VideoRef,
    destDir: string,
    options?: FetchAssetsOptions,
  ): Promise<MediaFetchResult>;
  /** 点点 AI 分析（仅小红书适配器实现）；onLoginWait 用于未登录时向调用方报告等待登录 */
  fetchDiandianSummary?(
    ref: VideoRef,
    options?: { signal?: AbortSignal; onLoginWait?: (message: string) => void },
  ): Promise<{ text: string; source: "diandian" }>;
}
