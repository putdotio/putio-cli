import { Schema } from "effect";
import type { Option } from "effect";

export const AUTH_PROFILE_NAME_DESCRIPTION =
  "Profile names must start with a letter or number and may contain letters, numbers, dots, underscores, or hyphens.";

export const AuthProfileName = Schema.Trim.pipe(
  Schema.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u)),
  Schema.brand("AuthProfileName"),
);

export type AuthProfileName = Schema.Schema.Type<typeof AuthProfileName>;

const decodeAuthProfileName = Schema.decodeUnknownOption(AuthProfileName);

export const parseAuthProfileName = (value: string): Option.Option<AuthProfileName> =>
  decodeAuthProfileName(value);

export const invalidAuthProfileMessage = (value: string) =>
  `Invalid auth profile \`${value}\`. ${AUTH_PROFILE_NAME_DESCRIPTION}`;
