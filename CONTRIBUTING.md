# Contributing

Corrections and improvements are welcome, above all buildings for which the answer is wrong.

1. Open an issue first if the change is large.
2. Fork the repository, make the change on a branch, and run `npm run verify`.
3. Open a pull request. The checks run on it once S3 Labs has approved the run.

S3 Labs reviews every change before it is merged. A merged change first goes to a private preview, and to
<https://s3spatial.com> only after a second approval, so it can take a while to appear there.

- `src/lib/spatial` is shared with Blind Spots, so a change there has to work for both tools.
- Don't attach building models or scans unless their licence lets everyone use them.
- By contributing, you agree that your work is published under the [MIT licence](LICENSE).
