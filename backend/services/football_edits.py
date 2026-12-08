"""Create complete chronological highlights, each capped at three minutes."""
import math

MAX_HIGHLIGHT_SECONDS = 180.0


def _duration(segments):
    return sum(segment['end_time'] - segment['start_time'] for segment in segments)


def _budgets(lengths, maximum):
    """Share time fairly, redistributing unused time from shorter goals."""
    budgets = [0.0] * len(lengths)
    remaining = set(range(len(lengths)))
    available = maximum
    while remaining:
        share = available / len(remaining)
        short = [i for i in remaining if lengths[i] <= share]
        if not short:
            for i in remaining:
                budgets[i] = share
            break
        for i in short:
            budgets[i] = lengths[i]
            available -= lengths[i]
            remaining.remove(i)
    return budgets


def _shorten_goal(clip, budget, compact=False):
    start, goal, end = (float(clip[key]) for key in ('start_time', 'goal_time', 'end_time'))
    replay_start, replay_end = clip.get('replay_start'), clip.get('replay_end')
    replay = (clip.get('replay_included') and replay_start is not None and replay_end is not None
              and goal < replay_start < replay_end <= end)
    # Every goal gets live action first. Replays share the remaining allowance.
    live_budget = budget * .7 if replay and budget >= 6 else budget
    before = min(goal - start, live_budget * (.62 if compact else .7))
    right = min(end, goal + live_budget - before, replay_start if replay else end)
    left = max(start, goal - before)
    segments = [dict(clip, start_time=left, end_time=right)]
    spare = budget - (right - left)
    if replay and spare >= .5:
        length = min(spare, replay_end - replay_start)
        center = (replay_start + replay_end) / 2
        left = max(replay_start, center - length / 2)
        segments.append(dict(clip, start_time=left, end_time=min(replay_end, left + length)))
    return segments


def _cap(goals, groups, compact=False):
    lengths = [_duration(group) for group in groups]
    if sum(lengths) > MAX_HIGHLIGHT_SECONDS:
        # A tiny margin protects against floating point sums crossing the limit.
        budgets = _budgets(lengths, MAX_HIGHLIGHT_SECONDS - .001)
        groups = [group if length <= budget else _shorten_goal(goal, budget, compact)
                  for goal, group, length, budget in zip(goals, groups, lengths, budgets)]
    return [segment for group in groups for segment in group]


def football_edit_plans(clips: list[dict], versions: int) -> list[tuple[str, list[dict]]]:
    if versions not in (1, 2):
        raise ValueError('Football supports one or two highlight versions.')
    goals = sorted(clips, key=lambda clip: float(clip.get('goal_time', -1)))
    if not goals:
        raise ValueError('No goals available for the highlight.')
    for clip in goals:
        start, goal, end = (float(clip.get(key, float('nan'))) for key in ('start_time', 'goal_time', 'end_time'))
        if not all(math.isfinite(t) for t in (start, goal, end)) or not 0 <= start <= goal < end:
            raise ValueError('Each football segment must contain a valid goal timestamp.')
    full = _cap(goals, [[dict(clip)] for clip in goals])
    plans = [('Highlight 1 - Lengkap', full)]
    if versions == 2:
        compact = []
        for clip in goals:
            start, goal, end = (float(clip[key]) for key in ('start_time', 'goal_time', 'end_time'))
            left = max(start, min(goal - 8, start + (goal - start) * 0.25))
            replay_start, replay_end = clip.get('replay_start'), clip.get('replay_end')
            replay = (clip.get('replay_included') and replay_start is not None and replay_end is not None
                      and goal < replay_start < replay_end <= end)
            if replay and replay_start > goal + 4:
                compact.append([dict(clip, start_time=left, end_time=goal + 4),
                                dict(clip, start_time=replay_start, end_time=replay_end)])
            else:
                right = max(goal + .1, end - min(1, (end - goal) * .15)) if not replay else end
                compact.append([dict(clip, start_time=left, end_time=right)])
        plans.append(('Highlight 2 - Padat', _cap(goals, compact, True)))
    return plans


def football_highlights(clips, versions):
    if not clips:
        return []
    return [dict(title=title, segments=segments, duration=round(_duration(segments), 6))
            for title, segments in football_edit_plans(clips, versions)]
