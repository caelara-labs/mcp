# Security policy

## Report a vulnerability

Email **ops@caelaralabs.com** with the subject "Security report". Please do not open a public issue for a vulnerability.

Include:

- the repository, package and version, or the URL
- the steps to reproduce it, and what an attacker could do with it
- how you would like to be credited, if at all

Please give us time to fix the problem before you publish it. While you test, use only your own accounts, keys and data, and
do not degrade the service for others.

Never send us a private key, a seed phrase or a live API key. If a key was exposed, say which kind and revoke it.

## Supported versions

Fixes go into the latest published version of each package. Please check that the problem exists there first.

## Non-custodial charter

Caelara Labs makes software that decides and proves, never custody.

- **We never hold customer funds.** Payments settle directly between the payer and the payee.
- **We never ask for private keys.** Where a package can create or use a wallet, its keys stay on your machine and are not sent
  to us.
- **Receipts are public proof.** They are signed with Ed25519 and can be checked offline against a published key set, without
  an account and without trusting us at the time of checking.
- **Screening is heuristic.** A clean result is not proof that something is safe.

Anything that breaks one of the first three statements is a vulnerability. Please report it.

Caelara Labs · https://caelaralabs.com
