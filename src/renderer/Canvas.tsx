import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Background,
  BaseEdge,
  Controls,
  Handle,
  MarkerType,
  PanOnScrollMode,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps
} from '@xyflow/react'
import { around, inPlace, isBlock, lineOf, samePlace, type Place, type Spot } from '../shared/flow'
import type { StepState } from '../shared/run'
import { timingText } from '../shared/schedule'
import { isAi, stepProblem, workflowProblem, type AiStep, type ApprovalStep, type Block, type Step } from '../shared/workflow'
import { livesOf, setupFor, useApp } from './App'
import { By, Effort, Status } from './bits'
import { STEP_LABEL, many, shownStatus } from './format'
import { GAP, HEIGHT, SPLIT, layout } from './layout'

type StartNode = Node<{ label: string; problem: string; selected: boolean; select(): void; add(): void }, 'start'>
type StepNode = Node<
  {
    step: AiStep | ApprovalStep
    provider: string
    /** Who does it. */
    by: string
    /** Where else the run can go from here. */
    branch: string
    problem: string
    status?: StepState['status']
    selected: boolean
    select(): void
    add(): void
  },
  'step'
>
type BlockNode = Node<{ step: Block; text: string; problem: string; status?: StepState['status']; selected: boolean; select(): void }, 'block'>
/** The name of a branch, above its steps. */
type LabelNode = Node<{ name: string; chosen: boolean; select(): void; add(): void }, 'label'>
/** Where branches meet again. */
type JoinNode = Node<{ name: string; add(): void }, 'join'>
type EndNode = Node<{ text: string; bad: boolean }, 'end'>
type AnyNode = StartNode | StepNode | BlockNode | LabelNode | JoinNode | EndNode

const Add = ({ label, onClick }: { label: string; onClick(): void }) => (
  <button className="add nopan" aria-label={label} title={label} onClick={onClick}>
    +
  </button>
)
const Out = () => <Handle id="down" type="source" position={Position.Bottom} isConnectable={false} />
const In = () => <Handle id="down" type="target" position={Position.Top} isConnectable={false} />
/** Where the arrows that lead back begin and end. */
const Side = () => (
  <>
    <Handle id="side" type="source" position={Position.Right} isConnectable={false} />
    <Handle id="side" type="target" position={Position.Right} isConnectable={false} />
  </>
)

/** An arrow back to an earlier step, around the right side of the steps between them. */
function BackEdge({ sourceX, sourceY, targetX, targetY, markerEnd, data }: EdgeProps<Edge<{ right: number }>>) {
  const { right } = data!
  const r = 9
  const path =
    `M ${sourceX} ${sourceY} H ${right - r} Q ${right} ${sourceY} ${right} ${sourceY - r} ` +
    `V ${targetY + r} Q ${right} ${targetY} ${right - r} ${targetY} H ${targetX + 3}`
  return <BaseEdge path={path} markerEnd={markerEnd} style={{ strokeDasharray: '4 4' }} />
}
/** A line that goes down, then across at the height `across`, and down again. */
function TurnEdge({ sourceX, sourceY, targetX, targetY, data }: EdgeProps<Edge<{ across: number }>>) {
  const { across } = data!
  const side = Math.sign(targetX - sourceX)
  const round = (height: number): number => Math.min(9, Math.abs(targetX - sourceX) / 2, Math.max(0, height))
  const [r, s] = [round(across - sourceY), round(targetY - across)]
  return (
    <BaseEdge
      path={
        `M ${sourceX} ${sourceY} V ${across - r} Q ${sourceX} ${across} ${sourceX + side * r} ${across} ` +
        `H ${targetX - side * s} Q ${targetX} ${across} ${targetX} ${across + s} V ${targetY}`
      }
    />
  )
}
const edgeTypes = { back: BackEdge, turn: TurnEdge }

// Every node carries the + button below it, so that the Tab key goes through the diagram from top to bottom.
const nodeTypes = {
  start: ({ data }: NodeProps<StartNode>) => (
    <>
      <button className="node edge nopan" aria-pressed={data.selected} onClick={data.select} title={data.label}>
        {data.label}
        {data.problem && <span className="err"> {data.problem}</span>}
      </button>
      <Add label="Add a step at the start" onClick={data.add} />
      <Out />
    </>
  ),
  step: ({ data: { step, ...data } }: NodeProps<StepNode>) => (
    <>
      <In />
      <Side />
      <button className="node nopan" aria-pressed={data.selected} onClick={data.select}>
        <span className="top">
          <span className="cut" dir="auto">
            {step.name}
          </span>
          {data.status && data.status !== 'pending' && <Status is={data.status}>{STEP_LABEL[data.status]}</Status>}
        </span>
        <span className="who">
          <By provider={data.provider}>{data.by}</By>
          {data.problem ? (
            <span className="err">{data.problem}</span>
          ) : isAi(step) ? (
            step.effort && <Effort level={step.effort} />
          ) : (
            <span className="file cut">{step.shows!.split('/').at(-1)}</span>
          )}
        </span>
        {data.branch && (
          <span className="small dim cut line" dir="auto">
            {data.branch}
          </span>
        )}
      </button>
      <Add label={`Add a step after ${step.name}`} onClick={data.add} />
      <Out />
    </>
  ),
  block: ({ data: { step, ...data } }: NodeProps<BlockNode>) => (
    <>
      <In />
      <button className="node block nopan" aria-pressed={data.selected} onClick={data.select}>
        <span className="name cut" dir="auto" title={step.name}>
          {step.name}
        </span>
        <span className="who">
          {data.problem ? (
            <span className="err">{data.problem}</span>
          ) : data.status && data.status !== 'pending' ? (
            <Status is={data.status}>{STEP_LABEL[data.status]}</Status>
          ) : (
            <span className="cut">{data.text}</span>
          )}
        </span>
      </button>
      <Out />
    </>
  ),
  label: ({ data }: NodeProps<LabelNode>) => (
    <>
      <In />
      {/* The same as a click on the block above it, so the Tab key leaves it out. */}
      <button className={data.chosen ? 'branch chosen nopan' : 'branch nopan'} tabIndex={-1} dir="auto" title={data.name} onClick={data.select}>
        {data.name}
      </button>
      <Add label={`Add a step to ${data.name}`} onClick={data.add} />
      <Out />
    </>
  ),
  join: ({ data }: NodeProps<JoinNode>) => (
    <>
      <In />
      <Add label={`Add a step after ${data.name}`} onClick={data.add} />
      <Out />
    </>
  ),
  end: ({ data }: NodeProps<EndNode>) => (
    <>
      <In />
      <p className={data.bad ? 'end err' : 'end'} role={data.bad ? 'alert' : undefined}>
        {data.text}
      </p>
    </>
  )
}

interface Props {
  onAdd(spot: Spot): void
  /** True after Run was pressed on a workflow without steps. */
  askForStep: boolean
}

export function Canvas(props: Props) {
  const box = useRef<HTMLElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry!.contentRect.width, height: entry!.contentRect.height }))
    observer.observe(box.current!)
    return () => observer.disconnect()
  }, [])
  return (
    <section ref={box} className="canvas" aria-label="Workflow steps">
      <ReactFlowProvider>
        <Diagram {...props} {...size} />
      </ReactFlowProvider>
    </section>
  )
}

function Diagram({ onAdd, askForStep, width, height }: Props & { width: number; height: number }) {
  const { workflow, data, lives, selected, select } = useApp()
  const flow = useReactFlow()
  const { id, start, steps } = workflow!
  const run = data.runs.find((r) => r.workflowId === id && (r.status === 'running' || r.status === 'waiting'))
  const asks = run ? livesOf(run, lives).filter((l) => l.asks.length).map((l) => l.stepId) : []
  const stateOf = (step: Step): StepState | undefined => run?.steps.find((s) => s.id === step.id)
  function statusOf(step: Step): StepState['status'] | undefined {
    const state = stateOf(step)
    return asks.includes(step.id) ? 'waiting' : state && shownStatus(run!, state)
  }

  const plan = layout(steps)
  const label = start.type === 'schedule' ? `Start: ${timingText(start)}${start.since ? '' : ' (off)'}` : start.fields.length ? `Start: ${start.fields.join(', ')}` : 'Start'
  const setup = setupFor(data, id)
  const problem = workflowProblem(workflow!, setup)?.short ?? ''
  const startWidth = Math.min(330, 60 + `${label} ${problem}`.trim().length * 8)
  const arrow = { type: MarkerType.Arrow, width: 16, height: 16, color: 'var(--line-2)' }
  const nodes: AnyNode[] = [
    {
      id: 'start',
      type: 'start',
      position: { x: -startWidth / 2, y: 0 },
      width: startWidth,
      height: HEIGHT.start,
      data: { label, problem, selected: selected.id === 'start', select: () => select('start'), add: () => onAdd({ in: null, after: null }) }
    }
  ]
  const edges: Edge[] = []
  const line = (from: string, to: string): void =>
    void edges.push({ id: `to-${to}`, source: from, sourceHandle: 'down', target: to, targetHandle: 'down', type: 'straight', markerEnd: arrow })
  const turn = (from: string, to: string, across: number): void =>
    void edges.push({ id: `${from}-${to}`, source: from, sourceHandle: 'down', target: to, targetHandle: 'down', type: 'turn', data: { across } })
  // The ids count up instead of using the step's own id, which changes when the step gets a new name.
  const nodeId = (step: Step): string => `step-${steps.indexOf(step)}`

  /** Adds the steps of the main line or of a branch, and returns the last node, from where the way goes on. */
  function put(place: Place, last: string): string {
    for (const step of inPlace(steps, place)) {
      const box = plan.steps.get(step.id)!
      const node = { id: nodeId(step), position: { x: box.x, y: box.y }, width: box.width, height: box.height }
      const shared = { problem: stepProblem(workflow!, step, setup)?.short ?? '', status: statusOf(step), selected: selected.id === step.id, select: () => select(step.id) }
      line(last, node.id)
      last = node.id
      if (!isBlock(step)) {
        nodes.push({ ...node, type: 'step', data: { step, ...shared, ...about(step), add: () => onAdd({ in: step.in, after: step.id }) } })
        continue
      }
      nodes.push({ ...node, type: 'block', data: { step, ...shared, text: blockText(step, steps) } })
      const state = stateOf(step)
      const join = { id: `${node.id}-join`, ...plan.joins.get(step.id)! }
      step.branches.forEach((branch, i) => {
        const name = plan.labels.get(step.id)![i]!
        const top = `${node.id}-branch-${i}`
        nodes.push({
          id: top,
          type: 'label',
          position: { x: name.x, y: name.y },
          width: name.width,
          height: name.height,
          data: {
            name: branch,
            chosen: state?.type === 'condition' && state.chose === branch,
            select: () => select(step.id),
            add: () => onAdd({ in: { step: step.id, branch }, after: null })
          }
        })
        turn(node.id, top, name.y - SPLIT / 2)
        turn(put({ step: step.id, branch }, top), join.id, join.y)
      })
      nodes.push({ id: join.id, type: 'join', position: { x: join.x - 1, y: join.y }, width: 2, height: 1, data: { name: step.name, add: () => onAdd({ in: step.in, after: step.id }) } })
      last = join.id
    }
    return last
  }
  function about(step: AiStep | ApprovalStep): { provider: string; by: string; branch: string } {
    if (step.type === 'approval') return { provider: 'you', by: 'You', branch: '' }
    const connection = data.connections.find((c) => c.id === step.connection)
    const by = connection?.models.find((m) => m.id === step.model)?.name ?? step.model ?? 'No model yet'
    const branch = step.onFail
      ? `If it finds problems: back to ${steps.find((s) => s.id === step.onFail!.goTo)?.name ?? 'a missing step'}`
      : step.mayEnd
        ? `If there is nothing to do: the ${lineOf(steps, step) ? 'branch' : 'run'} ends`
        : ''
    return { provider: connection?.provider ?? 'local', by, branch }
  }

  line(put(null, 'start'), 'end')
  nodes.push({
    id: 'end',
    type: 'end',
    position: { x: -165, y: plan.bottom },
    width: 330,
    height: HEIGHT.end,
    data: {
      text: steps.length ? 'End' : askForStep ? 'Add a step before you run. Press + above.' : 'No steps yet. Press + to add the first one.',
      bad: askForStep && !steps.length
    }
  })

  const back = steps.flatMap((from) => {
    const to = steps.find((s) => s.id === (isAi(from) ? from.onFail?.goTo : from.type === 'approval' && from.onReject))
    return to && steps.indexOf(to) < steps.indexOf(from) ? [{ from, to }] : []
  })
  /** How far the diagram reaches to each side of its middle, together with the arrows that lead back. */
  let reach = plan.width / 2
  back.forEach(({ from, to }, i) => {
    // It passes everything between the two in the innermost line that both are in.
    const places = [...around(steps, from), null]
    const place = places.find((p) => samePlace(p, to.in) || around(steps, to).some((q) => samePlace(p, q))) ?? null
    const items = inPlace(steps, place)
    const itemOf = (step: Step): number => items.findIndex((s) => s === step || around(steps, step).some((p) => p.step === s.id))
    const passed = items.slice(itemOf(to), itemOf(from) + 1).map((s) => plan.right.get(s.id)!)
    // Arrows that pass the same steps go next to each other.
    const others = back.slice(0, i).filter((o) => steps.indexOf(o.from) >= steps.indexOf(to)).length
    const right = Math.max(...passed) + (place ? 14 + others * 7 : 22 + others * 11)
    reach = Math.max(reach, right)
    edges.push({
      id: `back-${nodeId(from)}`,
      source: nodeId(from),
      sourceHandle: 'side',
      target: nodeId(to),
      targetHandle: 'side',
      type: 'back',
      data: { right },
      markerEnd: arrow
    })
  })

  // Another workflow starts at the top. Branches that do not fit make everything a bit smaller, as long as it can still be read.
  const fits = width ? Math.max(0.8, Math.min(1, width / (2 * reach + 40))) : 1
  useEffect(() => {
    if (width) void flow.setViewport({ x: width / 2, y: 26, zoom: fits })
  }, [id, width > 0])
  useEffect(() => {
    const { y, zoom } = flow.getViewport()
    if (width) void flow.setViewport({ x: width / 2, y: 26 + ((y - 26) * fits) / zoom, zoom: fits })
  }, [width, fits])

  // A step that was picked with the keyboard or just added may be outside the visible part.
  const box = plan.steps.get(selected.id)
  useEffect(() => {
    if (!height || !width) return
    const { x, y, zoom } = flow.getViewport()
    const top = y + (box?.y ?? 0) * zoom
    const bottom = top + (HEIGHT.more + GAP + HEIGHT.end) * zoom
    const left = x + (box?.x ?? 0) * zoom
    const right = left + (box?.width ?? 0) * zoom
    const down = top < 12 ? 26 - top : bottom > height ? height - bottom - 12 : 0
    const across = !box ? 0 : left < 12 ? 26 - left : right > width - 12 ? width - right - 26 : 0
    if (down || across) void flow.setViewport({ x: x + across, y: y + down, zoom })
  }, [selected.pick, box?.y, box?.x, height > 0])
  const wide = 2 * reach * fits > width

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      nodesDraggable={false}
      nodesConnectable={false}
      nodesFocusable={false}
      edgesFocusable={false}
      elementsSelectable={false}
      disableKeyboardA11y
      deleteKeyCode={null}
      selectionKeyCode={null}
      panOnScroll
      panOnScrollMode={wide ? PanOnScrollMode.Free : PanOnScrollMode.Vertical}
      zoomOnDoubleClick={false}
      minZoom={0.4}
      maxZoom={1.5}
      translateExtent={[
        [-reach - 700, -120],
        [reach + 700, plan.bottom + 420]
      ]}
    >
      <Background color="var(--dot)" gap={20} size={1.5} />
      <Controls showInteractive={false} fitViewOptions={{ padding: '24px', maxZoom: 1 }} />
    </ReactFlow>
  )
}

/** What a block does, in a few words. */
function blockText(step: Block, steps: Step[]): string {
  if (step.type === 'parallel') return `${many(step.branches.length, 'branch', 'branches')} at the same time`
  const decides = steps.find((s) => s.id === step.decides)
  return decides && isAi(decides) ? `Answer in ${decides.writes}` : 'You answer'
}
