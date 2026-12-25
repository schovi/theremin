# theremin

A browser theremin played with hand tracking. Commands and checks are in [`README.md`](README.md): run `npm run verify` before a push to `main`.

## Branches and parallel agents

Several agents can work in this checkout at the same time, and the repo is used on more than one Mac. Work never stays on one computer: **a task is done only when its commits are on GitHub.**

### Start from the current code

Run `git fetch origin` before the first edit, also when you continue an older branch. Then:

| Where                         | Command                                                                |
| ----------------------------- | ---------------------------------------------------------------------- |
| `main` in the shared checkout | `git merge --ff-only origin/main`. If it diverged: `git pull --rebase` |
| New branch                    | See [Choose where to work](#choose-where-to-work)                      |
| Existing branch               | `git pull --rebase` if it is on GitHub, then `git rebase origin/main`  |

- Rebase a branch again before its last push. If `main` brought changes to what you touched, rerun the checks for it.
- A branch stacked on another branch rebases onto that one.
- If another agent's uncommitted files block a rebase in the shared checkout, wait and retry. Never stash them.

### Choose where to work

Decide before the first edit. T3 does not copy uncommitted edits into a new worktree for a thread or a child agent, so do not count on it for a handoff.

| Work                                             | Where                                                                                                                                                           |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Small, low-risk change                           | The shared checkout, on `main`                                                                                                                                  |
| Bigger, risky, or unfinished work in a T3 thread | `t3_worktree_handoff` with `baseRef` `origin/main` and `startFromOrigin: true`. Call it last in the turn: the thread continues in the worktree on its next turn |
| Child agents that edit code in parallel          | `delegate_task` with `isolation: "worktree"`. It starts from your commit, so get the current code first                                                         |
| A new thread the user asked for                  | `t3_thread_launch` with a `worktree` workspace strategy                                                                                                         |
| Outside T3                                       | `git worktree add --no-track ../theremin-<topic> -b <branch> origin/main`                                                                                       |

- In a T3 thread, never run `git worktree add` by hand. T3 cannot see that worktree. If the thread already has its own worktree, stay in it.
- **Finish a branch:** rebase it, run the checks, then `git push origin HEAD:main`. Skip this when the task uses a pull request.
- **Clean up:** when the branch is on `main` and `git status` in its worktree is clean, remove the worktree without `--force`, then delete the branch here and on GitHub. Remove only worktrees your task created. If this thread runs in the worktree, tell the user it is safe to remove instead.

### Push every commit

Commit each finished piece once its checks pass, and push it right after, without asking.

- **`main`:** `git push origin main`. If GitHub rejects it, get the current code as above and push again. Never force-push `main`.
- **Other branch:** `git push -u --force-with-lease --force-if-includes origin <branch>`. If GitHub rejects it, another Mac pushed: run `git pull --rebase` first. Never use `--force`.
- **Unfinished work:** commit it on its branch with a subject that starts with `WIP:` and push it. Work that can outlast the session belongs on a branch, not on `main`.
- **Before the final answer:** `git status -sb` shows no `ahead` and none of your files. If a push fails, say so first in the answer.

### Work next to other agents

- A separate branch only in its own worktree. Never run `git checkout` or `git switch` in the shared checkout.
- In the shared checkout, stage and commit only your own paths. No `git add -A`, `git stash`, or `git reset`. Check `git diff --cached` for other agents' hunks.
- Expect HEAD to move between your commits. Read `git status` before each commit.

## Commits

- Imperative subject under 72 characters. No AI attribution lines.
