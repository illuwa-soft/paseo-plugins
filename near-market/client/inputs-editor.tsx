import { useState } from "react";
import { Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { judgmentGates, saveInputs, type CostKind, type CostPhase, type JobInputs, type MyselfInputs } from "../shared/economics";
import {
  CONTAINER_UNITS_HINT, emptyCost, GATE_TITLES, JUDGMENT_CHOICES, jobDraft, jobPayload, myselfDraft, myselfPayload, saveMessage, type CostDraft, type JobDraft, type MyselfDraft,
} from "./inputs-form";

type Colors = PluginSurfaceProps["theme"]["colors"];
type Message = { text: string; ok: boolean } | null;

const kindOptions: { value: CostKind; label: string }[] = [
  { value: "time", label: "시간(공통 시간단가)" }, { value: "token", label: "토큰(단가표)" }, { value: "container", label: "컨테이너(단가표)" }, { value: "other", label: "기타(USDC)" },
];
const phaseOptions: { value: CostPhase; label: string }[] = [{ value: "pre_award", label: "선정 전" }, { value: "post_award", label: "선정 후" }];
const sourceOptions = [{ value: "", label: "출처 없음" }, { value: "proposed", label: "제안 예정액" }, { value: "existing_bid", label: "기존 입찰액" }] as const;

function Feedback({ colors, message, errors }: { colors: Colors; message: Message; errors: string[] }) {
  return <>
    {errors.map((error, index) => <Text key={index} accessibilityRole="alert" style={{ fontSize: 12, color: colors.statusDanger }}>{error}</Text>)}
    {message && <Text accessibilityRole="alert" style={{ fontSize: 12, color: message.ok ? colors.statusSuccess : colors.statusWarning }}>{message.text}</Text>}
  </>;
}

function CostLineEditor({ line, onChange, onRemove }: { line: CostDraft; onChange: (line: CostDraft) => void; onRemove: () => void }) {
  return <SettingsCard>
    <SettingsInput label="비용 항목 이름" initialValue={line.label} onChangeText={(label) => onChange({ ...line, label })} />
    <SettingsSelect label="종류" value={line.kind} options={kindOptions} onValueChange={(kind) => onChange({ ...line, kind })} />
    <SettingsSelect label="시점" value={line.phase} options={phaseOptions} onValueChange={(phase) => onChange({ ...line, phase })} />
    {(line.kind === "token" || line.kind === "container") && <SettingsInput label="단가표 id" initialValue={line.rateId} onChangeText={(rateId) => onChange({ ...line, rateId })} />}
    <SettingsInput label={line.kind === "other" ? "low (USDC)" : "low (수량)"} hint="비워 두면 비용 불명으로 보류" initialValue={line.low} onChangeText={(low) => onChange({ ...line, low })} />
    <SettingsInput label={line.kind === "other" ? "base (USDC)" : "base (수량)"} initialValue={line.base} onChangeText={(base) => onChange({ ...line, base })} />
    <SettingsInput label={line.kind === "other" ? "high (USDC)" : "high (수량)"} initialValue={line.high} onChangeText={(high) => onChange({ ...line, high })} />
    <SettingsAction label={`항목 id ${line.id}`} actionLabel="항목 삭제" onPress={onRemove} />
  </SettingsCard>;
}

/**
 * Edits one job's operator inputs. Saving writes a new inputs revision through market.inputs.save;
 * it never touches the market. The amount A starts empty and is never filled from the budget.
 */
export function JobInputsEditor({ handle, jobId, revision, stored, colors, onSaved }: {
  handle: string; jobId: string; revision: number; stored: JobInputs | undefined; colors: Colors; onSaved: () => void;
}) {
  const save = useRpc(saveInputs);
  const [draft, setDraft] = useState<JobDraft>(() => jobDraft(stored));
  const [state, setState] = useState<{ message: Message; errors: string[]; saving: boolean }>({ message: null, errors: [], saving: false });
  const update = (patch: Partial<JobDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const setCost = (index: number, line: CostDraft) => update({ costs: draft.costs.map((item, position) => position === index ? line : item) });

  async function submit() {
    const payload = jobPayload(draft, stored, new Date().toISOString());
    if (!payload.ok) { setState({ message: null, errors: payload.errors, saving: false }); return; }
    setState({ message: null, errors: [], saving: true });
    try {
      const result = await save({ handle, baseRevision: revision, job: { jobId, inputs: payload.value } });
      setState({ message: saveMessage(result), errors: [], saving: false });
      onSaved();
    } catch { setState({ message: { ok: false, text: "입력을 저장하지 못했습니다." }, errors: [], saving: false }); }
  }

  return <View style={{ gap: 6 }}>
    <Text style={{ color: colors.foreground, fontWeight: "600" }}>운영 입력 · revision {revision}</Text>
    <SettingsCard>
      <SettingsInput label="제안 예정액 A (USDC)" hint="공고 예산은 A로 쓰지 않습니다. 소수 6자리까지, 반올림하지 않음" initialValue={draft.amount} onChangeText={(amount) => update({ amount })} />
      <SettingsSelect label="금액 출처" value={draft.amountSource} options={sourceOptions} onValueChange={(amountSource) => update({ amountSource })} />
      <SettingsInput label="금액 메모" initialValue={draft.amountNote} onChangeText={(amountNote) => update({ amountNote })} />
    </SettingsCard>
    {draft.costs.map((line, index) => <CostLineEditor key={line.id} line={line} onChange={(next) => setCost(index, next)}
      onRemove={() => update({ costs: draft.costs.filter((_, position) => position !== index) })} />)}
    <SettingsCard>
      <SettingsAction label={`비용 항목 ${draft.costs.length}개`} actionLabel="비용 항목 추가" onPress={() => update({ costs: [...draft.costs, emptyCost(draft.costs.length)] })} />
    </SettingsCard>
    <SettingsCard>
      <SettingsInput label="유효 경쟁 입찰 수" hint="비워 두면 경쟁 미확인" initialValue={draft.competitionCount} onChangeText={(competitionCount) => update({ competitionCount })} />
      <SettingsInput label="경쟁 근거 출처" initialValue={draft.competitionSource} onChangeText={(competitionSource) => update({ competitionSource })} />
      <SettingsInput label="구매자 완료 건수" initialValue={draft.buyerCompleted} onChangeText={(buyerCompleted) => update({ buyerCompleted })} />
      <SettingsInput label="구매자 지급 건수" initialValue={draft.buyerPaid} onChangeText={(buyerPaid) => update({ buyerPaid })} />
      <SettingsInput label="구매자 미해결 분쟁" initialValue={draft.buyerDisputes} onChangeText={(buyerDisputes) => update({ buyerDisputes })} />
      <SettingsInput label="구매 이력 출처" initialValue={draft.buyerSource} onChangeText={(buyerSource) => update({ buyerSource })} />
    </SettingsCard>
    <SettingsCard>
      {judgmentGates.map((gate) => <SettingsSelect key={gate} label={`의미 판정 · ${GATE_TITLES[gate]}`} value={draft.choices[gate]}
        options={[{ value: "", label: "판정 없음" }, ...JUDGMENT_CHOICES[gate]]} onValueChange={(choice) => update({ choices: { ...draft.choices, [gate]: choice } })} />)}
      <SettingsAction label="바뀐 판정만 운영자 입력으로 추가됩니다" actionLabel={state.saving ? "저장 중…" : "입력 저장"} disabled={state.saving} onPress={() => { void submit(); }} />
    </SettingsCard>
    <Feedback colors={colors} message={state.message} errors={state.errors} />
  </View>;
}

/** Edits the Myself in-progress commitments and the confirmation that the list is complete. */
export function MyselfEditor({ handle, revision, stored, colors, onSaved }: {
  handle: string; revision: number; stored: MyselfInputs | null | undefined; colors: Colors; onSaved: () => void;
}) {
  const save = useRpc(saveInputs);
  const [draft, setDraft] = useState<MyselfDraft>(() => myselfDraft(stored));
  const [state, setState] = useState<{ message: Message; errors: string[]; saving: boolean }>({ message: null, errors: [], saving: false });
  const setCommitment = (index: number, patch: Partial<MyselfDraft["commitments"][number]>) =>
    setDraft({ ...draft, commitments: draft.commitments.map((item, position) => position === index ? { ...item, ...patch } : item) });

  async function submit() {
    const payload = myselfPayload(draft);
    if (!payload.ok) { setState({ message: null, errors: payload.errors, saving: false }); return; }
    setState({ message: null, errors: [], saving: true });
    try {
      const result = await save({ handle, baseRevision: revision, myself: payload.value });
      setState({ message: saveMessage(result), errors: [], saving: false });
      onSaved();
    } catch { setState({ message: { ok: false, text: "입력을 저장하지 못했습니다." }, errors: [], saving: false }); }
  }

  const confirmed = stored?.complete && stored.confirmedAt ? `확인 ${stored.confirmedAt}` : "전체 입력 확인 없음: 모든 후보의 용량이 보류됩니다";
  return <View style={{ gap: 6 }}>
    <Text style={{ color: colors.foreground, fontWeight: "600" }}>Myself 진행 중 약정 · {confirmed}</Text>
    {draft.commitments.map((item, index) => <SettingsCard key={item.id}>
      <SettingsInput label="약정 이름" initialValue={item.label} onChangeText={(label) => setCommitment(index, { label })} />
      <SettingsInput label="선정 기간 내 남은 시간" initialValue={item.hours} onChangeText={(hours) => setCommitment(index, { hours })} />
      <SettingsInput label="컨테이너 수량" hint={CONTAINER_UNITS_HINT} initialValue={item.containerUnits} onChangeText={(containerUnits) => setCommitment(index, { containerUnits })} />
      <SettingsAction label={`약정 id ${item.id}`} actionLabel="약정 삭제" onPress={() => setDraft({ ...draft, commitments: draft.commitments.filter((_, position) => position !== index) })} />
    </SettingsCard>)}
    <SettingsCard>
      <SettingsAction label={`약정 ${draft.commitments.length}개`} actionLabel="약정 추가"
        onPress={() => setDraft({ ...draft, commitments: [...draft.commitments, { id: `m-${Date.now()}`, label: "", hours: "", containerUnits: "" }] })} />
      <SettingsSwitch label="Myself 목록 전체 입력 확인" hint="확인이 없으면 용량 게이트가 모든 후보를 보류합니다" value={draft.complete} onValueChange={(complete) => setDraft({ ...draft, complete })} />
      <SettingsAction label="저장하면 새 입력 revision이 생깁니다" actionLabel={state.saving ? "저장 중…" : "약정 저장"} disabled={state.saving} onPress={() => { void submit(); }} />
    </SettingsCard>
    <Feedback colors={colors} message={state.message} errors={state.errors} />
  </View>;
}
