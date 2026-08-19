// The rules harness brings the 'rule' actor into existence — augmentation
// composes with the /actors preset (identical shape) or a custom vocabulary.
// Same pattern as the agent subpath: the actor type is guaranteed present
// exactly when the code that dispatches as it is in the build.
import '../context.js';

declare module '../context.js' {
  interface ActorRegistry {
    /** an automation rule */
    rule: { ruleId: string };
  }
}
