At `73cf342af3746784fd4605865765c9b97d1e9574`, line 109 of scripts/simulate-fresh-merge.sh claims a semantic merge conflict whenever any command fails. The script has no evidence that the head passed the same checks. This is separate from the command splitting in #203. We saw the same message for ordinary lint failures in [the downstream merge job](https://github.com/link-foundation/package-registry-manager/actions/runs/50662214154/job/156329564975).

## Reproduce

In a disposable clean clone with the template prerequisites installed, make an empty commit on a branch based on origin/main. Run `false` on that branch, then run `GITHUB_BASE_REF=main FRESH_MERGE_CHECKS=false bash scripts/simulate-fresh-merge.sh`. Both checks fail and the trees are identical. The annotation nevertheless says the check passes on the pull request head.

## Workaround and proposed change

Compare failing step logs on the two revisions before investigating a merge conflict. Keep the failing status but report only that merged-tree checks failed. Reserve a semantic conflict diagnosis for checks that have independently passed on both inputs in matching environments. Add a test with an always-failing command and assert that the annotation makes no claim about the head. [Downstream regression test](https://github.com/link-foundation/package-registry-manager/pull/131).
