import { LocalizedError, type Msg } from "../i18n";

export class SkillError extends LocalizedError {
  override name = "SkillError";
  constructor(message: string | Msg, readonly status = 400, readonly code?: string, options?: ErrorOptions) {
    super(message, options);
  }
}
