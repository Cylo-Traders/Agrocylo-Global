# Wallet and dependency safety boundaries

Interactive wallet authorization belongs only in the explicit connect action;
session restoration and identity polling must use silent reads or report that a
wallet cannot provide one. The dependency audit workflow should scan every
independent npm lockfile and Cargo workspace, fail only on newly introduced
critical/high findings, and record reviewed baseline exceptions with dates.

Buyer activity should remain on the authenticated orders/query path rather than
an unreferenced component or direct unauthenticated fetch.
