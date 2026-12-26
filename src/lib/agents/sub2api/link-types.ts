import { defineFailures, type FailureCodeOf } from "@/lib/errors/registry";

/** Codes the link callback reports via `?linkError=` on the providers page. */
export const accountLinkFailures = defineFailures({
  link_unavailable: "Model account linking is not available.",
  link_denied: "The authorization was declined.",
  link_expired: "The authorization expired. Start again.",
  link_read_only:
    "The authorization was read-only, so no key could be created.",
  link_no_models: "This model account has no usable models.",
  link_failed: "The model account could not be linked.",
});

export type AccountLinkFailureCode = FailureCodeOf<typeof accountLinkFailures>;

/** The model account service offered in the add-provider dialog. */
export type AccountLinkOption = { name: string; startUrl: string };
