// 화질 선택칸의 선택지: 영상 화질 + 음성만(형식별). 화면·백그라운드·대기열이 같은 규칙을 쓴다.
//  - 음성만 · M4A: 원본 음성을 그대로 (다시 압축하지 않음)
//  - 음성만 · MP3: 개인용 빌드에서 컴패니언의 ffmpeg로 바꾼다 (호환성용)
//  - FLAC 같은 무손실 형식은 넣지 않는다: 원본이 이미 손실 압축(AAC 등)이라 용량만 커지고 음질은 그대로다
import type { DetectedMedia, Variant } from "./types";

export type AudioFormat = "m4a" | "mp3";
const AUDIO_PREFIX = "aud-";
/** 음성만 받는 선택지의 id (예: "aud-m4a") */
export const audioChoiceId = (f: AudioFormat) => AUDIO_PREFIX + f;
const AUDIO_LABEL: Record<AudioFormat, string> = { m4a: "음성만 · M4A (원본 음질)", mp3: "음성만 · MP3" };

/** 음성만 받을 수 있는가 (단일 파일은 음성을 따로 뽑지 않는다) */
function canAudio(m: DetectedMedia): boolean {
  if (m.kind === "youtube") return true;
  if (m.kind === "http") return false;
  return m.variants.some((v) => v.audio || v.video);
}

/** 화질 선택칸에 보여 줄 선택지 */
export function choicesOf(m: DetectedMedia): Variant[] {
  const video = m.variants.filter((v) => !v.audioOnly);
  // 음성 트랙만 있는 미디어(라디오 등)는 원래 목록 그대로
  if (!video.length || !canAudio(m)) return m.variants;
  const formats: AudioFormat[] = __PERSONAL__ ? ["m4a", "mp3"] : ["m4a"];
  return [...video, ...formats.map((f) => ({ id: audioChoiceId(f), label: AUDIO_LABEL[f], audioOnly: true, audioFormat: f }))];
}

/**
 * 선택지 id → 실제로 받을 화질. 음성 선택지는 음성 트랙이 있는 화질(음성 전용 화질이 있으면 그것, 없으면 가장 좋은 화질)을 바탕으로 한다.
 * 모르는 id면 첫 화질.
 */
export function resolveChoice(m: DetectedMedia, id: string | undefined): Variant | undefined {
  const exact = m.variants.find((v) => v.id === id);
  if (exact) return exact;
  if (id?.startsWith(AUDIO_PREFIX)) {
    const f = id.slice(AUDIO_PREFIX.length) as AudioFormat;
    if (f === "m4a" || (f === "mp3" && __PERSONAL__)) {
      const base = m.variants.find((v) => v.audioOnly) ?? m.variants.find((v) => !v.audioOnly);
      if (base) return { ...base, id, label: AUDIO_LABEL[f], audioOnly: true, audioFormat: f };
    }
  }
  return m.variants[0];
}

/**
 * 영상 화질 중 높이가 maxHeight 이하인 것 가운데 가장 좋은 것 (같은 높이면 비트레이트가 높은 것).
 * 그런 화질이 없으면 높이를 아는 가장 낮은 화질. 높이를 아는 영상 화질이 없으면 없음.
 */
export function bestAtOrBelow(variants: Variant[], maxHeight: number): Variant | undefined {
  const known = variants.filter((x) => !x.audioOnly && (x.height ?? 0) > 0);
  const fit = known.filter((x) => x.height! <= maxHeight).sort((x, y) => y.height! - x.height! || (y.bandwidth ?? 0) - (x.bandwidth ?? 0));
  if (fit[0]) return fit[0];
  return known.sort((x, y) => x.height! - y.height!)[0];
}
