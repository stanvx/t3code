import { msg } from "gt-react";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { useAuth } from "@clerk/react";
import { Link } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import {
  AgentFeedbackMode,
  DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG,
  DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
  MAX_WORKFLOW_SKIPPED_RUNS_KEPT,
  type EnvironmentId,
  type GlobalOrchestratorSetConfigInput,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { useProjects } from "~/state/entities";
import { globalOrchestratorEnvironment } from "~/state/globalOrchestrator";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { ScopedSwitch } from "./ScopedSwitch";
import { scheduledTaskDefaultModel } from "./scheduledTasksSettings.logic";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { firstManagedDenial, usePrimaryManagedPolicy } from "~/state/managedPolicy";

/** Features still settling in. */
export function LabsSettingsPanel() {
  const gt = useGT();
  return (
    <SettingsPageContainer>
      <SettingsSection id="beta" title={gt("Beta")}>
        <BoringSidebarRow />
        {/* Clerk is only mounted when this build has T3 Connect. */}
        {hasCloudPublicConfig() ? <GuestLinksRowWithSignIn /> : <GuestLinksRow />}
        <LinkedEnvironmentsRow />
        <WorkflowsRow />
        <WorkflowSkippedRunsRow />
        <GlobalOrchestratorRow />
        <PromptSuggestionsRow />
        <SimlockHostsRow />
        <FastWorktreeCheckoutRow />
        <AgentFeedbackRow />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function BoringSidebarRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("boring-sidebar")}
      devicePreference
      description={gt(
        "Group sidebar threads into project folders. Pinned threads stay on top, and Snoozed and Settled stay below the folders.",
      )}
      control={
        <Switch
          checked={settings.boringSidebarEnabled}
          onCheckedChange={(checked) => updateSettings({ boringSidebarEnabled: Boolean(checked) })}
          aria-label={gt("Boring sidebar (group by project)")}
        />
      }
    >
      {settings.boringSidebarEnabled ? (
        <div className="mt-2 mb-2 border-l-2 border-border/60 ps-3">
          <BoringSidebarMultilineRow />
        </div>
      ) : null}
    </SettingsRow>
  );
}

function BoringSidebarMultilineRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("boring-sidebar-multiline")}
      devicePreference
      className="px-0 py-2 sm:px-0"
      description={gt(
        "Show folder threads on two lines: the title, then the items you place on the sidebar thread card in Appearance.",
      )}
      control={
        <Switch
          checked={settings.boringSidebarMultilineRows}
          onCheckedChange={(checked) =>
            updateSettings({ boringSidebarMultilineRows: Boolean(checked) })
          }
          aria-label={gt("Two-line folder rows")}
        />
      }
    />
  );
}

/** Signed out of T3 Connect, the row offers to sign in instead of its switch. */
function GuestLinksRowWithSignIn() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const { isSignedIn } = useAuth();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  // `isSignedIn` is undefined until Clerk loads.
  if (isSignedIn !== false) return <GuestLinksRow />;
  return (
    <SettingsRow
      {...searchableSetting("guest-links")}
      description={gt(
        "Share a thread with a guest who watches it live in a browser and sends messages you approve. Sign in to T3 Connect to use guest links.",
      )}
      control={
        <Button size="sm" variant="outline" onClick={openAuthPrompt}>
          <T>Sign in</T>
        </Button>
      }
    />
  );
}

function GuestLinksRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const messages = useMessages();
  const scope = useOptionalSettingsScope();
  const primaryPolicy = usePrimaryManagedPolicy();
  // Guests arrive through T3 Connect, so a policy that turns Connect off turns this off too.
  const connectDenial = firstManagedDenial(
    scope
      ? scope.connectedEnvironments.map((environment) => environment.serverConfig?.managedPolicy)
      : [primaryPolicy],
    (policy) => managedCapabilityDenial(policy, "connect", messages),
  );
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("guest-links")}
      settingKeys={["guestSharingEnabled"]}
      // Turning guest links off still works without T3 Connect.
      managed={settings.guestSharingEnabled ? undefined : connectDenial}
      description={
        <T>
          Share a thread with a guest who watches it live in a browser and sends messages you
          approve. Needs T3 Connect: sign in and link this machine in{" "}
          <Link to="/settings/access" className="underline underline-offset-2">
            Sharing & access
          </Link>
          . Turning it off stops every guest link.
        </T>
      }
      control={
        <ScopedSwitch
          settingKeys={["guestSharingEnabled"]}
          checked={settings.guestSharingEnabled}
          onCheckedChange={(checked) => updateSettings({ guestSharingEnabled: Boolean(checked) })}
          aria-label={gt("Guest links")}
        />
      }
    />
  );
}

function LinkedEnvironmentsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("linked-environments-beta")}
      settingKeys={["linkedEnvironmentsEnabled"]}
      description={
        <T>
          Let agents here work on your other machines, and theirs here. Turn it on for each machine,
          then link them in{" "}
          <Link to="/settings/connections" className="underline underline-offset-2">
            Connections
          </Link>
          . While off, nothing new starts over a link; running tasks finish.
        </T>
      }
      control={
        <ScopedSwitch
          settingKeys={["linkedEnvironmentsEnabled"]}
          checked={settings.linkedEnvironmentsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ linkedEnvironmentsEnabled: Boolean(checked) })
          }
          aria-label={gt("Linked environments")}
        />
      }
    />
  );
}

function WorkflowsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("workflows-beta")}
      settingKeys={["workflowsEnabled"]}
      description={gt(
        "Run multi-step workflows from files in the workflows folder of this server's T3 home. Open them from the command palette. While off, nothing in that folder runs; runs wait until it is on again.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["workflowsEnabled"]}
          checked={settings.workflowsEnabled}
          onCheckedChange={(checked) => updateSettings({ workflowsEnabled: Boolean(checked) })}
          aria-label={gt("Workflows")}
        />
      }
    />
  );
}

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

export function WorkflowSkippedRunsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["workflowSkippedRunsKept"]);
  const gt = useGT();
  if (!settings.workflowsEnabled) return null;
  const kept = settings.workflowSkippedRunsKept;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("workflow-skipped-runs")}
      settingKeys={["workflowSkippedRunsKept"]}
      description={gt(
        "How many skipped runs each workflow keeps in its history. Older skipped runs are deleted; runs that did something are always kept.",
      )}
      resetAction={
        mixed || kept !== DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT ? (
          <SettingResetButton
            ariaLabel={gt("Reset skipped runs kept to default")}
            onClick={() =>
              updateSettings({ workflowSkippedRunsKept: DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT })
            }
          />
        ) : null
      }
      control={
        <div className="w-24">
          <NumberField
            value={mixed ? null : kept}
            min={0}
            max={MAX_WORKFLOW_SKIPPED_RUNS_KEPT}
            format={NO_GROUPING}
            size="sm"
            onValueCommitted={(value) => {
              if (value === null || !Number.isInteger(value) || (!mixed && value === kept)) return;
              updateSettings({ workflowSkippedRunsKept: value });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput
                aria-label={gt("Skipped runs kept")}
                placeholder={mixed ? gt("Mixed") : undefined}
                onKeyDown={commitNumberFieldOnEnter}
              />
            </NumberFieldGroup>
          </NumberField>
        </div>
      }
    />
  );
}

/** One coordinator per machine, so the row sets up the machine the scope shows first. */
function GlobalOrchestratorRow() {
  const { scope, environment, connectedEnvironments } = useSettingsScope();
  if (scope.kind === "project" || scope.kind === "checkout" || environment === null) return null;
  return (
    <GlobalOrchestratorSettings
      environmentId={environment.environmentId}
      machineLabel={connectedEnvironments.length > 1 ? environment.label : null}
    />
  );
}

function GlobalOrchestratorSettings({
  environmentId,
  machineLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly machineLabel: string | null;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const config =
    useAtomValue(globalOrchestratorEnvironment.configAtom(environmentId)) ??
    DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG;
  const canConfigure = useAtomValue(
    globalOrchestratorEnvironment.setConfig.permissionAtom(environmentId),
  );
  const setConfig = useAtomCommand(globalOrchestratorEnvironment.setConfig);
  const save = (input: GlobalOrchestratorSetConfigInput) => setConfig({ environmentId, input });
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("global-orchestrator-beta")}
      description={
        <>
          {gt(
            "Show what needs your decision in the sessions bar, with a briefing of every open thread and a coordinator thread you can ask about them.",
          )}
          {machineLabel === null
            ? null
            : ` ${gt("Set up on {machine}.", { machine: machineLabel })}`}
        </>
      }
      control={
        <Switch
          checked={config.enabled}
          disabled={!canConfigure}
          onCheckedChange={(checked) => {
            void save({ enabled: Boolean(checked) });
          }}
          aria-label={gt("Coordinator")}
        />
      }
    >
      {config.enabled ? (
        <div className="mt-2 mb-2 flex flex-col gap-2 border-l-2 border-border/60 ps-3">
          <GlobalOrchestratorProjectPicker
            environmentId={environmentId}
            projectId={config.projectId}
            disabled={!canConfigure}
            onChange={(projectId) => void save({ projectId })}
          />
          <GlobalOrchestratorModelPicker
            environmentId={environmentId}
            modelSelection={config.modelSelection}
            disabled={!canConfigure}
            onChange={(modelSelection) => void save({ modelSelection })}
          />
          <GlobalOrchestratorPermissionPicker
            runtimeMode={config.runtimeMode}
            disabled={!canConfigure}
            onChange={(runtimeMode) => void save({ runtimeMode })}
          />
          <GlobalOrchestratorInstructions
            key={config.instructions}
            instructions={config.instructions}
            disabled={!canConfigure}
            onChange={(instructions) => void save({ instructions })}
          />
          <div className="flex items-center justify-between gap-3">
            <span className="flex flex-col">
              <span className="text-sm">
                <T>Wake the coordinator when a thread needs you</T>
              </span>
              <span className="text-muted-foreground text-xs">
                <T>Each wake is a paid turn. Wakes that arrive while one waits join it.</T>
              </span>
            </span>
            <Switch
              checked={config.nudges}
              disabled={!canConfigure}
              onCheckedChange={(checked) => void save({ nudges: Boolean(checked) })}
              aria-label={gt("Wake the coordinator when a thread needs you")}
            />
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="flex flex-col">
              <span className="text-sm">
                <T>Talk to the coordinator</T>
              </span>
              <span className="text-muted-foreground text-xs">
                <T>
                  Adds Talk to the Coordinator row for live calls. Needs a Codex provider; its voice
                  uses that account's usage.
                </T>
              </span>
            </span>
            <Switch
              checked={config.voice}
              disabled={!canConfigure}
              onCheckedChange={(checked) => void save({ voice: Boolean(checked) })}
              aria-label={gt("Talk to the coordinator")}
            />
          </div>
          <RecreateCoordinatorButton
            environmentId={environmentId}
            exists={config.threadId !== null}
            disabled={!canConfigure}
          />
        </div>
      ) : null}
    </SettingsRow>
  );
}

function GlobalOrchestratorProjectPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly disabled: boolean;
  readonly onChange: (projectId: ProjectId | null) => void;
}) {
  const gt = useGT();
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === props.environmentId &&
      !project.isScratch &&
      (project.archivedAt == null || project.id === props.projectId),
  );
  const titleOf = (projectId: ProjectId | null) =>
    projectId === null
      ? gt("No project")
      : (projects.find((project) => project.id === projectId)?.title ?? projectId);
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-sm">
        <T>Coordinator project</T>
      </span>
      <Select
        value={props.projectId}
        disabled={props.disabled}
        onValueChange={(projectId: ProjectId | null) => {
          if (projectId !== props.projectId) props.onChange(projectId);
        }}
      >
        <SelectTrigger size="sm" className="w-full sm:w-48" aria-label={gt("Coordinator project")}>
          <SelectValue>{(projectId: ProjectId | null) => titleOf(projectId)}</SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          <SelectItem hideIndicator value={null}>
            {gt("No project")}
          </SelectItem>
          {projects.map((project) => (
            <SelectItem key={project.id} hideIndicator value={project.id} label={project.title}>
              <span className="block truncate">{project.title}</span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

function GlobalOrchestratorPermissionPicker(props: {
  readonly runtimeMode: RuntimeMode;
  readonly disabled: boolean;
  readonly onChange: (runtimeMode: RuntimeMode) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-sm">
        <T>Coordinator permissions</T>
      </span>
      <Select
        value={props.runtimeMode}
        disabled={props.disabled}
        onValueChange={(value: RuntimeMode | null) => {
          if (value !== null && value !== props.runtimeMode) props.onChange(value);
        }}
      >
        <SelectTrigger
          size="sm"
          className="w-full sm:w-48"
          aria-label={gt("Coordinator permissions")}
        >
          <SelectValue>{(value: RuntimeMode) => m(runtimeModeConfig[value].label)}</SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          {runtimeModeOptions.map((mode) => (
            <SelectItem
              key={mode}
              hideIndicator
              value={mode}
              label={m(runtimeModeConfig[mode].label)}
            >
              {m(runtimeModeConfig[mode].label)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

/** Saved when the field loses focus, as thread title instructions are. */
function GlobalOrchestratorInstructions(props: {
  readonly instructions: string;
  readonly disabled: boolean;
  readonly onChange: (instructions: string) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-2">
      <span className="flex flex-col">
        <span className="text-sm">
          <T>Coordinator instructions</T>
        </span>
        <span className="text-muted-foreground text-xs">
          <T>Added to T3's coordinator brief when a new one starts.</T>
        </span>
      </span>
      <Textarea
        aria-label={gt("Coordinator instructions")}
        rows={4}
        defaultValue={props.instructions}
        placeholder={gt("Read ~/AGENTS.md for the repo map. Keep replies short.")}
        disabled={props.disabled}
        onBlur={(event) => {
          const next = event.target.value.trim();
          if (next !== props.instructions) props.onChange(next);
        }}
      />
    </div>
  );
}

/** Project, model, permissions and instructions apply when a coordinator starts; this starts a new one. */
function RecreateCoordinatorButton(props: {
  readonly environmentId: EnvironmentId;
  readonly exists: boolean;
  readonly disabled: boolean;
}) {
  const recreate = useAtomCommand(globalOrchestratorEnvironment.recreateThread);
  const [pending, setPending] = useState(false);
  if (!props.exists) return null;
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-muted-foreground text-xs">
        <T>
          Changes here apply to the next coordinator. The current one settles once it finishes;
          nothing is deleted.
        </T>
      </span>
      <Button
        size="xs"
        variant="outline"
        disabled={props.disabled || pending}
        onClick={async () => {
          setPending(true);
          await recreate({ environmentId: props.environmentId, input: {} });
          setPending(false);
        }}
      >
        <T>Recreate coordinator</T>
      </Button>
    </div>
  );
}

function GlobalOrchestratorModelPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly modelSelection: ModelSelection | null;
  readonly disabled: boolean;
  readonly onChange: (modelSelection: ModelSelection | null) => void;
}) {
  const gt = useGT();
  const settings = useEnvironmentSettings(props.environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const instanceEntries = providerInstanceEntriesFor(providers, settings, null);
  const shown = props.modelSelection ?? scheduledTaskDefaultModel(settings, null, instanceEntries);
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-sm">
        <T>Coordinator model</T>
      </span>
      <div className="flex items-center gap-1">
        {props.modelSelection === null ? null : (
          <SettingResetButton
            ariaLabel={gt("Use the default model for the coordinator")}
            onClick={() => props.onChange(null)}
          />
        )}
        {shown === null ? (
          <span className="text-muted-foreground text-sm">
            <T>No agent is available.</T>
          </span>
        ) : (
          <ProviderModelPicker
            environmentId={props.environmentId}
            activeInstanceId={shown.instanceId}
            model={shown.model}
            lockedProvider={null}
            instanceEntries={instanceEntries}
            modelOptionsByInstance={getCustomModelOptionsByInstance(
              settings,
              providers,
              shown.instanceId,
              shown.model,
            )}
            isComposerOwned={false}
            disabled={props.disabled}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            triggerAriaLabel={gt("Coordinator model")}
            onInstanceModelChange={(instanceId, model) => {
              if (instanceId === shown.instanceId && model === shown.model) return;
              props.onChange(createModelSelection(instanceId, model));
            }}
          />
        )}
      </div>
    </div>
  );
}

function PromptSuggestionsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("prompt-suggestions-beta")}
      settingKeys={["promptSuggestionsEnabled"]}
      description={gt(
        "Show a predicted next message in the empty composer after a Claude or Codex turn. Tab uses it. Each is an extra cached request on your plan. Needs Codex 0.165+. Claude threads update on restart.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["promptSuggestionsEnabled"]}
          checked={settings.promptSuggestionsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ promptSuggestionsEnabled: Boolean(checked) })
          }
          aria-label={gt("Suggest next prompt")}
        />
      }
    />
  );
}

function SimlockHostsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("simlock-hosts")}
      settingKeys={["simlockDeviceHostsEnabled"]}
      description={
        <T>
          Let the Device panel lease simulators and emulators from your own{" "}
          <a
            href="https://incubator.callstack.com/simlock/"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            Simlock
          </a>{" "}
          pool, added in{" "}
          <Link to="/settings/devices" className="underline underline-offset-2">
            Devices
          </Link>
          . An alpha that may change or break. T3 Code never installs Simlock.
        </T>
      }
      control={
        <ScopedSwitch
          settingKeys={["simlockDeviceHostsEnabled"]}
          checked={settings.simlockDeviceHostsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ simlockDeviceHostsEnabled: Boolean(checked) })
          }
          aria-label={gt("Simlock device hosts")}
        />
      }
    />
  );
}

/** Shows only when every machine in scope is a Mac, since only macOS servers honor it. */
function FastWorktreeCheckoutRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.fastWorktreeCheckout !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("worktree-fast-checkout")}
      settingKeys={["fastWorktreeCheckout"]}
      description={gt(
        "On a Mac, clone new worktrees from a checkout cached in the T3 home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["fastWorktreeCheckout"]}
          checked={settings.fastWorktreeCheckout}
          onCheckedChange={(checked) => updateSettings({ fastWorktreeCheckout: Boolean(checked) })}
          aria-label={gt("Fast worktree checkout")}
        />
      }
    />
  );
}

/** Shows only when every machine in scope honors it; older servers drop the setting. */
const AGENT_FEEDBACK_MODES = AgentFeedbackMode.literals;
const AGENT_FEEDBACK_MODE_LABELS: Record<AgentFeedbackMode, string> = {
  off: msg("Off"),
  "on-request": msg("When I ask"),
  auto: msg("Automatic"),
};
const AGENT_FEEDBACK_MODE_DESCRIPTIONS: Record<AgentFeedbackMode, string> = {
  off: msg("Agents send no feedback to the T3 team."),
  "on-request": msg(
    "When you ask, agents show you a short report about T3 Code and send it to the T3 team if you approve.",
  ),
  auto: msg(
    "Agents also report T3 Code problems they hit on their own, such as a T3 tool that failed.",
  ),
};

function AgentFeedbackRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const m = useMessages();
  const mixed = useScopedSettingsMixed(["agentFeedback"]);
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) => environment.serverConfig?.environment.capabilities.agentFeedback !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("agent-feedback")}
      settingKeys={["agentFeedback"]}
      description={
        mixed
          ? gt("The selected machines use different agent feedback modes.")
          : m(AGENT_FEEDBACK_MODE_DESCRIPTIONS[settings.agentFeedback.mode])
      }
      control={
        <Select
          value={mixed ? null : settings.agentFeedback.mode}
          onValueChange={(mode) => {
            if (mode !== null) updateSettings({ agentFeedback: { mode } });
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt("Agent feedback")}>
            <SelectValue>
              {(mode: AgentFeedbackMode | null) =>
                mode === null ? gt("Mixed") : m(AGENT_FEEDBACK_MODE_LABELS[mode])
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {AGENT_FEEDBACK_MODES.map((mode) => (
              <SelectItem key={mode} hideIndicator value={mode}>
                {m(AGENT_FEEDBACK_MODE_LABELS[mode])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
