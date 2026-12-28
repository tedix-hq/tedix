"""Time spent waiting for a type-check slot, so time limits can leave it out.

A waiting check appends the slice it has just waited, as "<from> <to>" in epoch
seconds. Each line is complete on its own: a killed waiter leaves no open
interval behind.
"""

ENV = "TEDIX_TYPE_CHECK_WAIT_LOG"


def waited(path, since, until):
    """Seconds between since and until in which at least one check was waiting."""
    if not path:
        return 0.0
    slices = []
    try:
        with open(path) as log:
            for line in log:
                try:
                    start, end = map(float, line.split())
                except ValueError:
                    continue
                start, end = max(start, since), min(end, until)
                if end > start:
                    slices.append((start, end))
    except OSError:
        return 0.0
    total, covered = 0.0, since
    for start, end in sorted(slices):
        total += max(0.0, end - max(start, covered))
        covered = max(covered, end)
    return total
