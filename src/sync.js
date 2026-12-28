// Times are seconds, wall clock timestamps are milliseconds.
function planSync(local, remote, ageMs) {
  if (!local || !remote || !finite(remote.time) || remote.time < 0) return {
    error: 'No usable video / 영상 없음'
  };
  if (local.ad || remote.ad) return {
    error: 'Ad playback / 광고 재생 중'
  };
  // A trailer on /browse or an unrelated page must never receive a film's controls.
  const netflix = local.platform === 'Netflix' || remote.platform === 'Netflix' ||
    String(local.contentId).startsWith('nf:') || String(remote.contentId).startsWith('nf:');
  if (netflix && (!watchURL(remote.contentId) || local.contentId !== remote.contentId))
    return { error: 'Different video / 방장과 같은 넷플릭스 작품을 열어 주세요.' };
  if (local.contentId && remote.contentId && local.contentId !== remote.contentId) return {
    error: 'Different video / 다른 영상'
  };
  if (!local.live && !remote.live && finite(local.duration) && finite(remote.duration) && Math.abs(local.duration - remote.duration) > 3) return {
    error: 'Different edition / 영상 길이 불일치'
  };
  if (local.live !== remote.live) return {
    error: 'Different stream type / 스트림 불일치'
  };
  const rate = finite(remote.rate) && remote.rate >= 0.25 && remote.rate <= 4 ? remote.rate : 1;
  const advance = remote.playing && !remote.buffering ? Math.max(0, Math.min(5000, ageMs)) / 1000 * rate : 0;
  let target = remote.time + advance;
  if (remote.live) {
    if (!finite(remote.epoch) || !finite(local.epoch)) return {
      error: 'Live clock unavailable / 라이브 절대시간 없음'
    };
    target = local.time + (remote.epoch - local.epoch) / 1000 + advance;
  }
  const drift = target - local.time,
    abs = Math.abs(drift);
  const hard = abs > 1.5 || (!remote.playing || !local.playing && netflix) && abs > 0.15;
  // A newly loaded HTML media element can have metadata but no seekable
  // ranges until the first play call. Only prime an exact, on-demand match.
  if (hard && netflix && !local.live && local.ranges.length === 0 && !local.playing &&
      remote.playing && !remote.buffering && finite(local.duration) && target <= local.duration) {
    return { drift, seek: null, playing: true, rate };
  }
  if (hard && !local.ranges.some(([a, b]) => target >= a - 0.05 && target <= b + 0.05)) return {
    error: 'Outside seekable range / 탐색 범위 밖',
    drift
  };
  return {
    drift,
    seek: hard ? Math.max(0, target) : null,
    playing: remote.playing && !remote.buffering,
    rate: !hard && remote.playing && !remote.buffering && abs > 0.12 ? Math.min(4, Math.max(0.25, rate + Math.max(-0.08, Math.min(0.08, drift * 0.12)))) : rate
  };
}
function clockSample(t0, t1, t2, t3) {
  const rtt = t3 - t0 - (t2 - t1);
  if (![t0, t1, t2, t3].every(finite) || rtt < 0 || rtt > 5000 || t2 < t1) return null;
  return {
    rtt,
    offset: (t1 - t0 + (t2 - t3)) / 2
  };
}
function chooseLeader(peers) {
  return [...peers].sort((a, b) => a.joined - b.joined || a.id.localeCompare(b.id))[0]?.id || null;
}
