/**
 * The two shell scripts that end a process when the one that started it is gone.
 *
 * Both read a pipe whose other end the host holds and never closes while it
 * lives. The pipe closes when the host process goes away, however it went —
 * a crash and SIGKILL included — and the reader then kills what it guards.
 * A line on the pipe is the host talking: `r` releases the guard for good,
 * `s` asks it to stand down if there is nothing left to guard, `k` has it kill
 * its group at once — a host that is still there needs no more than that.
 */

/**
 * Kills what descends from the guarded processes but left their group — a
 * child that made itself a group or session leader, as Claude Code's shell
 * commands do. `g` is the group (or, with `tree`, the one process) it starts
 * from; a descendant that leads a group of its own takes that group with it.
 * Only a chain of live parents can be followed: a process whose parent already
 * exited (a double fork, `nohup … &` from a shell that returned) belongs to
 * `init` and is not found.
 */
const sweepDescendants = (start: "group" | "tree", root: string): string =>
  [
    `/bin/ps -axo pid=,ppid=,pgid= 2>/dev/null | /usr/bin/awk -v g="${root}" '`,
    "{ parent[$1] = $2; group[$1] = $3 }",
    "END {",
    start === "group" ? "  for (p in group) if (group[p] == g) mine[p] = 1" : "  mine[g] = 1",
    "  do {",
    "    grew = 0",
    "    for (p in parent) if (!(p in mine) && (parent[p] in mine)) { mine[p] = 1; left[p] = 1; grew = 1 }",
    "  } while (grew)",
    "  for (p in left) print p, group[p]",
    "}' | while read -r p q; do",
    '  if [ "$p" = "$q" ]; then kill -KILL -- "-$p"; else kill -KILL "$p"; fi',
    "done 2>/dev/null",
  ].join("\n");

/**
 * What `/bin/sh -c` runs in place of a command; `"$@"` is the command.
 *
 * Standard input is the pipe. It is moved to descriptor 3, where a subshell —
 * the watchdog — blocks reading it and, when it closes without a word,
 * SIGKILLs first what left the group and then its own process group. The
 * group is killed from inside, so its id cannot have been reused for something
 * else. The command then replaces this shell (`exec`): it is the group leader,
 * with the pid the host was given, default signal handling, `/dev/null` on
 * standard input and no extra descriptor.
 *
 * Standard input rather than a descriptor of its own, because of how Node
 * counts: a child's `close` waits for every pipe it was given except its
 * standard input, and the watchdog can hold this one long after the command
 * has exited.
 *
 * `s`: the command's shell has exited. The watchdog stays only if something
 * other than itself is still in the group, and then guards that.
 *
 * `immune` ignores SIGTERM, SIGHUP and SIGINT in the watchdog — set before the
 * fork, so no signal can reach it ahead of its own `trap` — for a host that
 * signals the group and still wants it guarded through the grace period. Left
 * out, a SIGTERM to the group ends the watchdog with everything else, and a
 * host that waits for the group to be gone sees what it always saw.
 */
export const tiedScript = (options: { immune: boolean }): string =>
  [
    "exec 3<&0 </dev/null",
    ...(options.immune ? ["trap '' TERM HUP INT"] : []),
    "( while :; do",
    "  if read -r c <&3; then",
    '    case "$c" in',
    "      r) exit 0 ;;",
    "      k) kill -KILL 0 ;;",
    // `$PPID` of a shell the command substitution execs is this subshell: the watchdog's own pid.
    "      s) me=$(exec /bin/sh -c 'echo $PPID')",
    `         n=$(/bin/ps -axo pid=,ppid=,pgid= 2>/dev/null | /usr/bin/awk -v g="$$" -v me="$me" '`,
    "{ parent[$1] = $2; group[$1] = $3 }",
    "END {",
    "  if (NR == 0) exit",
    "  for (p in group) if (group[p] == g) {",
    "    own = 0",
    "    for (q = p; q in parent; q = parent[q]) if (q == me) { own = 1; break }",
    "    if (!own) n++",
    "  }",
    "  print n + 0",
    "}')",
    '         [ "$n" = 0 ] && exit 0 ;;',
    "    esac",
    "  else",
    sweepDescendants("group", "$$"),
    "    kill -KILL 0",
    "  fi",
    "done ) </dev/null >/dev/null 2>&1 &",
    ...(options.immune ? ["trap - TERM HUP INT"] : []),
    "exec 3<&-",
    'exec "$@"',
  ].join("\n");

/**
 * The guard of a process this host did not start through {@link tiedScript}:
 * `$1` is its pid, `$2` whether it leads a process group (`group`) or is one
 * process with whatever descends from it (`tree`).
 *
 * It runs outside what it guards, so it kills by number — and only after
 * checking that the pid is still the process it was shown: the start time it
 * read when it began must be the start time now. A pid that was reused, or a
 * leader that is gone, is left alone.
 */
export const guardScript = [
  'born=$(LC_ALL=C TZ=UTC /bin/ps -o lstart= -p "$1" 2>/dev/null)',
  '[ -n "$born" ] || exit 0',
  "trap '' TERM HUP INT",
  "while :; do",
  "  if read -r c <&3; then",
  '    [ "$c" = r ] && exit 0',
  "  else",
  '    [ "$(LC_ALL=C TZ=UTC /bin/ps -o lstart= -p "$1" 2>/dev/null)" = "$born" ] || exit 0',
  '    if [ "$2" = group ]; then',
  sweepDescendants("group", "$1"),
  '      kill -KILL -- "-$1"',
  "    else",
  sweepDescendants("tree", "$1"),
  '      kill -KILL "$1"',
  "    fi",
  "    exit 0",
  "  fi",
  "done",
].join("\n");
