#!/bin/sh
# Self-test for commit-guard (the global pre-commit/commit-msg guard).
# Scratch repo lives inside this hooks directory, never a system temp dir,
# and is removed on exit. Run: sh ~/.config/git/hooks/test.sh
set -u

hooks=$(cd "$(dirname "$0")" && pwd)
work="$hooks/.selftest"
errfile="$hooks/.selftest.err"
# Build the forbidden strings by concatenation so this file itself stays clean
# if the hooks directory is ever committed to a repository.
bad="connor"'franc'
spaced="connor"' franc'
pass=0
fail=0

cleanup() {
	cd "$hooks" 2>/dev/null || :
	rm -rf "$work" "$errfile"
}
trap cleanup EXIT INT TERM

ok() {
	pass=$((pass + 1))
	printf 'ok   %s\n' "$1"
}

nok() {
	fail=$((fail + 1))
	printf 'FAIL %s %s\n' "$1" "${2:-}" >&2
	[ -f "$errfile" ] && sed 's/^/     | /' "$errfile" >&2
}

expect() { # desc want-exit got-exit
	if [ "$2" = "$3" ]; then ok "$1"; else nok "$1" "(want exit $2, got $3)"; fi
}

newrepo() {
	rm -rf "$work"
	mkdir -p "$work" || exit 1
	cd "$work" || exit 1
	git init -q .
	git config user.name tester
	git config user.email tester@example.com
	git config commit.gpgsign false
	git config core.hooksPath "$hooks"
	printf 'hello\n' > alpha
	git add -f alpha
}

# Commits with any extra args, captures exit code, stderr -> $errfile.
try_commit() {
	git commit -q "$@" >/dev/null 2>"$errfile"
	printf '%s' "$?"
}

newrepo
expect 'accepts clean commit' 0 "$(try_commit -m 'add alpha')"

newrepo
expect 'accepts unrelated name fragments' 0 "$(try_commit -m 'connor and franc, separately')"

newrepo
status=$(try_commit -m "add helper for $bad paths")
expect 'rejects handle in commit message' 1 "$status"
if grep -qF '$CODE' "$errfile"; then
	ok 'error message points at $CODE'
else
	nok 'error message points at $CODE'
fi

newrepo
expect 'rejects handle in second -m block' 1 "$(try_commit -m 'clean subject' -m "see /Users/$bad/code")"

newrepo
printf 'x\n' > "badfile-$bad"
git add -f "badfile-$bad"
expect 'rejects handle in staged filename' 1 "$(try_commit -m 'add data file')"

newrepo
printf 'author: %s\n' "$spaced" > notes
git add -f notes
expect 'rejects spaced name in staged content' 1 "$(try_commit -m 'add notes')"

newrepo
git commit -q -m 'baseline' 2>/dev/null
printf 'leak %s\n' "$spaced" >> alpha
git add -f alpha
expect 'rejects handle added by a later diff' 1 "$(try_commit -m 'touch alpha')"

newrepo
git checkout -q -b "feat/$bad-profile"
expect 'rejects handle in branch name' 1 "$(try_commit -m 'clean subject')"

printf '\n%s passed, %s failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
