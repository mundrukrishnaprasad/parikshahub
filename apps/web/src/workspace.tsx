import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Code } from "@astryxdesign/core/Code";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Grid } from "@astryxdesign/core/Grid";
import { Heading } from "@astryxdesign/core/Heading";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { Spinner } from "@astryxdesign/core/Spinner";
import { Stack } from "@astryxdesign/core/Stack";
import { Table, type TableColumn } from "@astryxdesign/core/Table";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useEffect, useState, type ReactNode } from "react";
import {
  ApiError,
  api,
  downloadAdmitCard,
  formatDateTime,
  formatMoney,
  type AdminStats,
  type AnswerKeyRecord,
  type ApplicationRecord,
  type DepartmentNotification,
  type DepartmentRecord,
  type FeePayment,
  type FeeSummary,
  type NotificationSummary,
  type ObjectionSummary,
  type PublicationReadiness,
  type ResultRevision,
  type Role,
  type SessionUser,
  type SheetRecord,
  type UploadBatch
} from "./api";

type ResourceState<T> =
  | { status: "loading" }
  | { status: "ready"; data: T }
  | { status: "error"; message: string; statusCode?: number };

function useResource<T>(loader: () => Promise<T>): {
  state: ResourceState<T>;
  reload: () => void;
} {
  const [state, setState] = useState<ResourceState<T>>({ status: "loading" });
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    loader()
      .then((data) => {
        if (!cancelled) {
          setState({ status: "ready", data });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setState({
            status: "error",
            message: error instanceof Error ? error.message : String(error),
            ...(error instanceof ApiError ? { statusCode: error.status } : {})
          });
        }
      });
    return () => {
      cancelled = true;
    };
    // The loader is intentionally re-created on every render; reloading is
    // explicit through the nonce so background renders cannot trigger fetches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonce]);

  return { state, reload: () => setNonce((value) => value + 1) };
}

function statusTone(status: string): "success" | "warning" | "error" | "neutral" {
  const value = status.toLowerCase();
  if (
    ["succeeded", "ready", "final", "sent", "delivered", "published", "valid", "allocated", "ok"].includes(
      value
    )
  ) {
    return "success";
  }
  if (["failed", "corrupt", "invalid", "blocked", "unknown", "unallocated"].includes(value)) {
    return "error";
  }
  if (["pending", "queued", "review", "filed", "processing", "publishing", "retry"].includes(value)) {
    return "warning";
  }
  return "neutral";
}

function StatusBadge({ value }: { value: string }) {
  return <Badge label={value} variant={statusTone(value)} />;
}

function Metric({ label, value }: { label: string; value: ReactNode }) {
  return (
    <Card padding={4} elevation="low">
      <Stack gap={1}>
        <Text type="label" color="secondary">
          {label}
        </Text>
        <Heading level={3}>{value}</Heading>
      </Stack>
    </Card>
  );
}

function MetricGrid({ children }: { children: ReactNode }) {
  return (
    <Grid columns={{ minWidth: 190, max: 4 }} gap={3}>
      {children}
    </Grid>
  );
}

function Panel({
  title,
  description,
  onRefresh,
  isLoading,
  endContent,
  children
}: {
  title: string;
  description?: string;
  onRefresh?: () => void;
  isLoading?: boolean;
  endContent?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card padding={5} elevation="low">
      <Stack gap={4}>
        <Stack
          direction="horizontal"
          gap={3}
          justify="between"
          align="center"
          wrap="wrap"
        >
          <Stack gap={1}>
            <Heading level={2}>{title}</Heading>
            {description ? <Text color="secondary">{description}</Text> : null}
          </Stack>
          <Stack direction="horizontal" gap={2} align="center">
            {endContent}
            {onRefresh ? (
              <Button
                label="Refresh"
                variant="secondary"
                isLoading={isLoading}
                onClick={onRefresh}
              />
            ) : null}
          </Stack>
        </Stack>
        <Divider />
        {children}
      </Stack>
    </Card>
  );
}

function LoadingRow({ label }: { label: string }) {
  return (
    <Stack direction="horizontal" gap={2} align="center">
      <Spinner size="sm" />
      <Text color="secondary">{label}</Text>
    </Stack>
  );
}

function ErrorBanner({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Banner
      status="error"
      title="The request could not be completed"
      description={message}
      container="section"
      collapsible={false}
    >
      <Button label="Try again" variant="secondary" onClick={onRetry} />
    </Banner>
  );
}

function AsyncBody<T>({
  resource,
  loadingLabel,
  children
}: {
  resource: { state: ResourceState<T>; reload: () => void };
  loadingLabel: string;
  children: (data: T) => ReactNode;
}) {
  if (resource.state.status === "loading") {
    return <LoadingRow label={loadingLabel} />;
  }
  if (resource.state.status === "error") {
    return <ErrorBanner message={resource.state.message} onRetry={resource.reload} />;
  }
  return <>{children(resource.state.data)}</>;
}

interface PaymentPage {
  items: FeePayment[];
  total: number;
}

interface ObjectionWithApplication extends ObjectionSummary {
  application?: { name: string };
}

interface KeyPage {
  items: AnswerKeyRecord[];
}

interface ObjectionPage {
  items: ObjectionWithApplication[];
  total: number;
}

interface DepartmentPage {
  items: DepartmentRecord[];
}

interface DepartmentNotificationPage {
  items: DepartmentNotification[];
}

interface EventRow {
  [key: string]: unknown;
  id: string;
  type: string;
  status: string;
  attempts: number;
  occurredAt: string;
}

interface EventPage {
  items: EventRow[];
  total: number;
}

interface AuditRow {
  [key: string]: unknown;
  id: string;
  entity: string;
  entityId: string;
  action: string;
  actorId?: string | null;
  createdAt: string;
}

interface AuditPage {
  items: AuditRow[];
  total: number;
}

function paymentColumns(): TableColumn<FeePayment>[] {
  return [
    {
      key: "gatewayPaymentId",
      header: "Gateway payment",
      renderCell: (payment) => <Code>{payment.gatewayPaymentId}</Code>
    },
    { key: "applicationId", header: "Application" },
    { key: "purpose", header: "Purpose" },
    {
      key: "amountPaise",
      header: "Amount",
      align: "end",
      renderCell: (payment) => <Text hasTabularNumbers>{formatMoney(payment.amountPaise)}</Text>
    },
    {
      key: "status",
      header: "Status",
      renderCell: (payment) => <StatusBadge value={payment.status} />
    },
    {
      key: "receivedAt",
      header: "Received",
      renderCell: (payment) => <Text type="supporting">{formatDateTime(payment.receivedAt)}</Text>
    }
  ];
}

const DISTRICT_OPTIONS = [
  { value: "d1", label: "District 1" },
  { value: "d2", label: "District 2" },
  { value: "d3", label: "District 3" }
];

const ACCESSIBILITY_OPTIONS = [
  { value: "none", label: "No special requirement" },
  { value: "ground_floor", label: "Ground-floor seat" },
  { value: "scribe", label: "Scribe" }
];

function StartApplicationPanel({
  user,
  onCreated
}: {
  user: SessionUser;
  onCreated: () => void;
}) {
  const [name, setName] = useState(user.name);
  const [dateOfBirth, setDateOfBirth] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState(user.email);
  const [category, setCategory] = useState("general");
  const [preference1, setPreference1] = useState<string | null>(null);
  const [preference2, setPreference2] = useState<string | null>(null);
  const [preference3, setPreference3] = useState<string | null>(null);
  const [accessibility, setAccessibility] = useState<string | null>("none");
  const [submitState, setSubmitState] = useState<
    { status: "idle" } | { status: "working" } | { status: "error"; message: string }
  >({ status: "idle" });

  async function submit(): Promise<void> {
    const preferences = [preference1, preference2, preference3].filter(
      (value): value is string => Boolean(value)
    );
    if (!name.trim() || !phone.trim() || !email.trim() || !dateOfBirth.trim()) {
      setSubmitState({
        status: "error",
        message: "Name, date of birth, phone and email are required."
      });
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth.trim())) {
      setSubmitState({
        status: "error",
        message: "Date of birth must be in YYYY-MM-DD format."
      });
      return;
    }
    if (preferences.length === 0) {
      setSubmitState({
        status: "error",
        message: "Choose at least one district preference."
      });
      return;
    }
    setSubmitState({ status: "working" });
    try {
      await api("/applications", {
        method: "POST",
        body: {
          name: name.trim(),
          dateOfBirth: dateOfBirth.trim(),
          phone: phone.trim(),
          email: email.trim(),
          category: category.trim() || "general",
          districtPreferences: preferences,
          accessibility: accessibility ?? "none"
        }
      });
      setSubmitState({ status: "idle" });
      onCreated();
    } catch (error) {
      setSubmitState({
        status: "error",
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }

  return (
    <Panel
      title="Start your application"
      description={`Signed in as ${user.name}. Complete the form to register for the exam.`}
    >
      <Stack gap={4}>
        <Text color="secondary">
          Your application is tied to one shift. After submitting, pay the exam
          fee to become eligible for seat allocation and an admit card.
        </Text>
        <Grid columns={{ minWidth: 220, max: 2 }} gap={3}>
          <TextInput label="Full name" value={name} onChange={setName} isRequired />
          <TextInput
            label="Date of birth"
            value={dateOfBirth}
            onChange={setDateOfBirth}
            placeholder="YYYY-MM-DD"
            isRequired
          />
          <TextInput
            label="Phone"
            type="tel"
            value={phone}
            onChange={setPhone}
            isRequired
          />
          <TextInput
            label="Email"
            type="email"
            value={email}
            onChange={setEmail}
            isRequired
          />
          <TextInput
            label="Category"
            value={category}
            onChange={setCategory}
            description="Used for fee waiver eligibility."
          />
          <Selector
            label="Accessibility requirement"
            options={ACCESSIBILITY_OPTIONS}
            value={accessibility}
            onChange={setAccessibility}
            hasClear
          />
        </Grid>
        <Stack gap={3}>
          <Heading level={3}>District preferences</Heading>
          <Text type="supporting">
            Preference 1 is required. The allocator tries preferences in order.
          </Text>
          <Grid columns={{ minWidth: 220, max: 3 }} gap={3}>
            <Selector
              label="Preference 1"
              options={DISTRICT_OPTIONS}
              value={preference1}
              onChange={setPreference1}
              isRequired
              hasClear
            />
            <Selector
              label="Preference 2"
              options={DISTRICT_OPTIONS}
              value={preference2}
              onChange={setPreference2}
              isOptional
              hasClear
            />
            <Selector
              label="Preference 3"
              options={DISTRICT_OPTIONS}
              value={preference3}
              onChange={setPreference3}
              isOptional
              hasClear
            />
          </Grid>
        </Stack>
        {submitState.status === "error" ? (
          <Banner
            status="error"
            title="Application could not be submitted"
            description={submitState.message}
            collapsible={false}
          />
        ) : null}
        <Stack direction="horizontal" gap={2}>
          <Button
            label="Submit application"
            variant="primary"
            isLoading={submitState.status === "working"}
            onClick={() => {
              void submit();
            }}
          />
        </Stack>
      </Stack>
    </Panel>
  );
}

function CandidatePanel({ user }: { user: SessionUser }) {
  const application = useResource(() => api<ApplicationRecord>("/applications/me"));
  const [downloadState, setDownloadState] = useState<
    { status: "idle" } | { status: "working" } | { status: "error"; message: string }
  >({ status: "idle" });
  const [payState, setPayState] = useState<
    { status: "idle" } | { status: "working" } | { status: "error"; message: string }
  >({ status: "idle" });

  async function pay(applicationId: string): Promise<void> {
    setPayState({ status: "working" });
    try {
      await api(`/applications/${encodeURIComponent(applicationId)}/pay`, {
        method: "POST"
      });
      setPayState({ status: "idle" });
      application.reload();
    } catch (error) {
      setPayState({
        status: "error",
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }

  async function download(applicationId: string): Promise<void> {
    setDownloadState({ status: "working" });
    try {
      await downloadAdmitCard(applicationId);
      setDownloadState({ status: "idle" });
    } catch (error) {
      setDownloadState({
        status: "error",
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }

  if (application.state.status === "error" && application.state.statusCode === 404) {
    return (
      <StartApplicationPanel
        user={user}
        onCreated={() => {
          application.reload();
        }}
      />
    );
  }

  return (
    <Panel
      title="My application"
      description="Your registration, fee ledger, allocation and admit card."
      onRefresh={application.reload}
      isLoading={application.state.status === "loading"}
    >
      <AsyncBody resource={application} loadingLabel="Loading your application">
        {(record) => {
          const latestCard = record.admitCards?.[0];
          return (
            <Stack gap={5}>
              <MetricGrid>
                <Metric label="Application" value={<Code>{record.id}</Code>} />
                <Metric label="Application status" value={<StatusBadge value={record.status} />} />
                <Metric label="Fee status" value={<StatusBadge value={record.feeStatus} />} />
                <Metric
                  label="Allocation"
                  value={
                    record.allocation ? (
                      <Text>
                        {record.allocation.shiftId} · seat {record.allocation.seatNumber}
                      </Text>
                    ) : (
                      <Text color="secondary">Not allocated</Text>
                    )
                  }
                />
                <Metric
                  label="Admit card"
                  value={
                    latestCard ? (
                      <Stack direction="horizontal" gap={2} align="center">
                        <StatusBadge value={latestCard.status} />
                        <Text type="supporting">v{latestCard.version}</Text>
                      </Stack>
                    ) : (
                      <Text color="secondary">Not generated</Text>
                    )
                  }
                />
              </MetricGrid>

              <Stack gap={2}>
                <Heading level={3}>Candidate details</Heading>
                <List listStyle="none" density="compact">
                  <ListItem label={`Name: ${record.name}`} />
                  <ListItem label={`Email: ${record.email}`} />
                  <ListItem label={`Phone: ${record.phone}`} />
                  <ListItem label={`Category: ${record.category}`} />
                  <ListItem
                    label={`District preferences: ${record.districtPreferences.join(", ")}`}
                  />
                  <ListItem label={`Accessibility: ${record.accessibility}`} />
                </List>
              </Stack>

              {record.allocation ? (
                <Stack gap={2}>
                  <Heading level={3}>Exam allocation</Heading>
                  <List listStyle="none" density="compact">
                    <ListItem label={`Centre: ${record.allocation.centreId}`} />
                    <ListItem label={`District: ${record.allocation.districtId}`} />
                    <ListItem label={`Shift: ${record.allocation.shiftId}`} />
                    <ListItem label={`Seat number: ${record.allocation.seatNumber}`} />
                    <ListItem label={`Preference rank: ${record.allocation.preferenceRank}`} />
                  </List>
                </Stack>
              ) : null}

              <Stack gap={3}>
                <Stack
                  direction="horizontal"
                  gap={3}
                  justify="between"
                  align="center"
                  wrap="wrap"
                >
                  <Heading level={3}>Admit card</Heading>
                  {latestCard?.status === "ready" ? (
                    <Button
                      label="Download PDF"
                      variant="primary"
                      isLoading={downloadState.status === "working"}
                      onClick={() => {
                        void download(record.id);
                      }}
                    />
                  ) : null}
                </Stack>
                {downloadState.status === "error" ? (
                  <Banner
                    status="error"
                    title="Admit card download failed"
                    description={downloadState.message}
                    collapsible={false}
                  />
                ) : null}
                {latestCard ? (
                  <List listStyle="none" density="compact">
                    <ListItem label={`Version: ${latestCard.version}`} />
                    <ListItem label={`Status: ${latestCard.status}`} />
                    <ListItem label={`Centre: ${latestCard.centreId ?? "Not available"}`} />
                    <ListItem label={`Shift: ${latestCard.shiftId ?? "Not available"}`} />
                    <ListItem label={`Issued: ${formatDateTime(latestCard.issuedAt)}`} />
                  </List>
                ) : (
                  <Text color="secondary">
                    The admit card appears after allocation and generation complete.
                  </Text>
                )}
              </Stack>

              <Stack gap={3}>
                <Stack
                  direction="horizontal"
                  gap={3}
                  justify="between"
                  align="center"
                  wrap="wrap"
                >
                  <Heading level={3}>Fee ledger</Heading>
                  {record.feeStatus === "pending" ? (
                    <Button
                      label="Pay exam fee"
                      variant="primary"
                      isLoading={payState.status === "working"}
                      onClick={() => {
                        void pay(record.id);
                      }}
                    />
                  ) : null}
                </Stack>
                {payState.status === "error" ? (
                  <Banner
                    status="error"
                    title="Payment could not be completed"
                    description={payState.message}
                    collapsible={false}
                  />
                ) : null}
                {record.payments && record.payments.length > 0 ? (
                  <Table
                    data={record.payments}
                    columns={paymentColumns()}
                    idKey="id"
                    density="compact"
                    hasHover
                  />
                ) : (
                  <Text color="secondary">No payments recorded.</Text>
                )}
                {record.waiver ? (
                  <Text type="supporting">Waiver: {record.waiver.reason}</Text>
                ) : null}
              </Stack>

              {record.objections && record.objections.length > 0 ? (
                <Stack gap={3}>
                  <Heading level={3}>Objections</Heading>
                  <List listStyle="none" density="compact">
                    {record.objections.map((objection) => (
                      <ListItem
                        key={objection.id}
                        label={`Question ${objection.questionId} on ${objection.shiftId}: ${objection.status}`}
                      />
                    ))}
                  </List>
                </Stack>
              ) : null}
            </Stack>
          );
        }}
      </AsyncBody>
    </Panel>
  );
}

function FinancePanel() {
  const summary = useResource(() => api<FeeSummary>("/fees/summary"));
  const payments = useResource(() => api<PaymentPage>("/fees/payments?pageSize=25"));
  const notifications = useResource(() => api<NotificationSummary>("/notifications/summary"));

  return (
    <Stack gap={5}>
      <Panel
        title="Fee ledger"
        description="Collection, refunds and waiver position across the examination."
        onRefresh={() => {
          summary.reload();
          payments.reload();
          notifications.reload();
        }}
        isLoading={
          summary.state.status === "loading" ||
          payments.state.status === "loading" ||
          notifications.state.status === "loading"
        }
      >
        <AsyncBody resource={summary} loadingLabel="Loading the fee summary">
          {(data) => (
            <Stack gap={4}>
              <MetricGrid>
                <Metric label="Exam fees" value={formatMoney(data.examCollectedPaise)} />
                <Metric label="Objection fees" value={formatMoney(data.objectionCollectedPaise)} />
                <Metric label="Refunded" value={formatMoney(data.refundedPaise)} />
                <Metric label="Net collected" value={formatMoney(data.netPaise)} />
                <Metric label="Successful payments" value={data.succeeded} />
                <Metric label="Failed payments" value={data.failed} />
                <Metric label="Waivers" value={data.waivers} />
                <Metric label="Applications" value={data.applications} />
              </MetricGrid>

              <Stack gap={3}>
                <Heading level={3}>Recent payments</Heading>
                <AsyncBody resource={payments} loadingLabel="Loading payments">
                  {(page) =>
                    page.items.length > 0 ? (
                      <Table
                        data={page.items}
                        columns={paymentColumns()}
                        idKey="id"
                        density="compact"
                        hasHover
                      />
                    ) : (
                      <Text color="secondary">No payments recorded yet.</Text>
                    )
                  }
                </AsyncBody>
              </Stack>

              <Stack gap={3}>
                <Heading level={3}>Notification delivery</Heading>
                <AsyncBody resource={notifications} loadingLabel="Loading delivery summary">
                  {(data) => (
                    <Stack direction="horizontal" gap={6} wrap="wrap">
                      <Stack gap={1}>
                        <Text type="label" color="secondary">
                          Total
                        </Text>
                        <Text weight="medium" hasTabularNumbers>
                          {data.total}
                        </Text>
                      </Stack>
                      {Object.entries(data.byStatus).map(([status, count]) => (
                        <Stack key={status} gap={1}>
                          <Text type="label" color="secondary">
                            {status}
                          </Text>
                          <Text weight="medium" hasTabularNumbers>
                            {count}
                          </Text>
                        </Stack>
                      ))}
                    </Stack>
                  )}
                </AsyncBody>
              </Stack>
            </Stack>
          )}
        </AsyncBody>
      </Panel>
    </Stack>
  );
}

function ControllerPanel() {
  const stats = useResource(() => api<AdminStats>("/admin/stats"));
  const revisions = useResource(() => api<{ items: ResultRevision[] }>("/admin/revisions"));
  const readiness = useResource(() => api<PublicationReadiness>("/results/readiness"));
  const [publishing, setPublishing] = useState(false);
  const [publishMessage, setPublishMessage] = useState<
    { tone: "success" | "error"; text: string } | null
  >(null);

  async function publishResults(): Promise<void> {
    setPublishing(true);
    setPublishMessage(null);
    try {
      await api("/results/publish", {
        method: "POST",
        body: { reason: "Published from the control room" }
      });
      setPublishMessage({ tone: "success", text: "A new result revision has been published." });
      stats.reload();
      revisions.reload();
      readiness.reload();
    } catch (error) {
      setPublishMessage({
        tone: "error",
        text: error instanceof Error ? error.message : String(error)
      });
    } finally {
      setPublishing(false);
    }
  }

  const revisionColumns: TableColumn<ResultRevision>[] = [
    { key: "revision", header: "Revision", align: "end" },
    { key: "reason", header: "Reason" },
    { key: "candidateCount", header: "Candidates", align: "end" },
    { key: "rows", header: "Rows", align: "end" },
    {
      key: "publishedAt",
      header: "Published",
      renderCell: (revision) => <Text type="supporting">{formatDateTime(revision.publishedAt)}</Text>
    },
    {
      key: "announcedAt",
      header: "Announced",
      renderCell: (revision) => <Text type="supporting">{formatDateTime(revision.announcedAt)}</Text>
    }
  ];

  return (
    <Stack gap={5}>
      <Panel
        title="Result control room"
        description="Publication readiness, announced revisions and platform totals."
        onRefresh={() => {
          stats.reload();
          revisions.reload();
          readiness.reload();
        }}
        isLoading={
          stats.state.status === "loading" ||
          revisions.state.status === "loading" ||
          readiness.state.status === "loading"
        }
      >
        <Stack gap={5}>
          <AsyncBody resource={stats} loadingLabel="Loading platform totals">
            {(data) => (
              <MetricGrid>
                <Metric label="Applications" value={data.applications} />
                <Metric label="Allocations" value={data.allocations} />
                <Metric label="Admit cards" value={data.admitCards} />
                <Metric label="Sheets" value={data.sheets} />
                <Metric label="Scores" value={data.scores} />
                <Metric label="Result revisions" value={data.resultRevisions} />
                <Metric label="Objections" value={data.objections} />
                <Metric label="Platform time" value={<Text type="supporting">{formatDateTime(data.currentTime)}</Text>} />
              </MetricGrid>
            )}
          </AsyncBody>

          <Stack gap={3}>
            <Heading level={3}>Publication readiness</Heading>
            <AsyncBody resource={readiness} loadingLabel="Checking publication readiness">
              {(data) =>
                data.ok ? (
                  <Banner
                    status="success"
                    title="All checks pass"
                    description={`${data.scoredSheets} of ${data.expectedSheets} expected sheets are scored and no sheet is under review.`}
                    collapsible={false}
                  />
                ) : (
                  <Banner
                    status="warning"
                    title="Publication is blocked"
                    description={`${data.scoredSheets} of ${data.expectedSheets} expected sheets are scored. ${data.reviewSheets} sheets are in review.`}
                    collapsible={false}
                  >
                    <List listStyle="disc" density="compact">
                      {data.blockers.map((blocker) => (
                        <ListItem key={blocker} label={blocker} />
                      ))}
                    </List>
                  </Banner>
                )
              }
            </AsyncBody>
          </Stack>

          {publishMessage ? (
            <Banner
              status={publishMessage.tone}
              title={
                publishMessage.tone === "success"
                  ? "Results published"
                  : "Publication failed"
              }
              description={publishMessage.text}
              isDismissable
              collapsible={false}
            />
          ) : null}

          <Stack direction="horizontal" gap={3} align="center" wrap="wrap">
            <Button
              label="Publish current results"
              variant="primary"
              isLoading={publishing}
              isDisabled={readiness.state.status === "ready" && !readiness.state.data.ok}
              onClick={() => {
                void publishResults();
              }}
            />
            <Text type="supporting" color="secondary">
              Creates a new immutable revision from the latest scored sheets.
            </Text>
          </Stack>

          <Stack gap={3}>
            <Heading level={3}>Published revisions</Heading>
            <AsyncBody resource={revisions} loadingLabel="Loading revisions">
              {(page) =>
                page.items.length > 0 ? (
                  <Table
                    data={page.items}
                    columns={revisionColumns}
                    idKey="revision"
                    density="compact"
                  />
                ) : (
                  <Text color="secondary">No result revision has been published.</Text>
                )
              }
            </AsyncBody>
          </Stack>
        </Stack>
      </Panel>
    </Stack>
  );
}

function ScannerPanel() {
  const batches = useResource(() => api<{ items: UploadBatch[]; total: number }>("/uploads/batches?pageSize=25"));
  const review = useResource(() => api<{ items: SheetRecord[]; total: number }>("/sheets?status=review&pageSize=15"));

  const batchColumns: TableColumn<UploadBatch>[] = [
    { key: "batchId", header: "Batch", renderCell: (batch) => <Code>{batch.batchId}</Code> },
    { key: "hubId", header: "Hub" },
    { key: "total", header: "Sheets", align: "end" },
    {
      key: "startedAt",
      header: "Started",
      renderCell: (batch) => <Text type="supporting">{formatDateTime(batch.startedAt)}</Text>
    },
    {
      key: "completedAt",
      header: "Status",
      renderCell: (batch) =>
        batch.completedAt ? <StatusBadge value="completed" /> : <StatusBadge value="in progress" />
    }
  ];

  const sheetColumns: TableColumn<SheetRecord>[] = [
    { key: "sheetId", header: "Sheet", renderCell: (sheet) => <Code>{sheet.sheetId}</Code> },
    { key: "applicationId", header: "Application" },
    { key: "shiftId", header: "Shift" },
    { key: "reviewReason", header: "Reason" },
    {
      key: "receivedAt",
      header: "Received",
      renderCell: (sheet) => <Text type="supporting">{formatDateTime(sheet.receivedAt)}</Text>
    }
  ];

  return (
    <Stack gap={5}>
      <Panel
        title="Scanning and ingestion"
        description="Upload batches from scanning hubs and sheets waiting for manual review."
        onRefresh={() => {
          batches.reload();
          review.reload();
        }}
        isLoading={batches.state.status === "loading" || review.state.status === "loading"}
      >
        <Stack gap={5}>
          <AsyncBody resource={batches} loadingLabel="Loading upload batches">
            {(page) => (
              <Stack gap={3}>
                <MetricGrid>
                  <Metric label="Upload batches" value={page.total} />
                  <Metric
                    label="Sheets in review"
                    value={
                      review.state.status === "ready" ? review.state.data.total : "Loading"
                    }
                  />
                </MetricGrid>
                <Table
                  data={page.items}
                  columns={batchColumns}
                  idKey="id"
                  density="compact"
                  hasHover
                  emptyState={<EmptyState title="No upload batches yet" isCompact />}
                />
              </Stack>
            )}
          </AsyncBody>

          <Stack gap={3}>
            <Heading level={3}>Manual review queue</Heading>
            <AsyncBody resource={review} loadingLabel="Loading review queue">
              {(page) => (
                <Table
                  data={page.items}
                  columns={sheetColumns}
                  idKey="sheetId"
                  density="compact"
                  hasHover
                  emptyState={<EmptyState title="No sheets need review" isCompact />}
                />
              )}
            </AsyncBody>
          </Stack>
        </Stack>
      </Panel>
    </Stack>
  );
}

function ExpertPanel() {
  const keys = useResource(() => api<KeyPage>("/keys"));
  const review = useResource(
    () => api<{ items: SheetRecord[]; total: number }>("/sheets?status=review&pageSize=20")
  );
  const objections = useResource(
    () => api<ObjectionPage>("/objections?status=filed&pageSize=20")
  );
  const [resolving, setResolving] = useState<string | null>(null);
  const [resolveError, setResolveError] = useState<string | null>(null);

  async function resolve(objectionId: string, upheld: boolean): Promise<void> {
    setResolving(objectionId);
    setResolveError(null);
    try {
      await api(`/objections/${encodeURIComponent(objectionId)}/resolve`, {
        method: "POST",
        body: {
          upheld,
          reason: upheld ? "Expert panel upheld the objection" : "Expert panel rejected the objection"
        }
      });
      objections.reload();
    } catch (error) {
      setResolveError(error instanceof Error ? error.message : String(error));
    } finally {
      setResolving(null);
    }
  }

  const keyColumns: TableColumn<AnswerKeyRecord>[] = [
    { key: "id", header: "Key", renderCell: (key) => <Code>{key.id}</Code> },
    { key: "shiftId", header: "Shift" },
    { key: "version", header: "Version", align: "end" },
    { key: "status", header: "Status", renderCell: (key) => <StatusBadge value={key.status} /> },
    {
      key: "publishedAt",
      header: "Published",
      renderCell: (key) => <Text type="supporting">{formatDateTime(key.publishedAt)}</Text>
    },
    { key: "reason", header: "Reason" }
  ];

  const sheetColumns: TableColumn<SheetRecord>[] = [
    { key: "sheetId", header: "Sheet", renderCell: (sheet) => <Code>{sheet.sheetId}</Code> },
    { key: "applicationId", header: "Application" },
    { key: "shiftId", header: "Shift" },
    { key: "reviewReason", header: "Reason" }
  ];

  const objectionColumns: TableColumn<ObjectionWithApplication>[] = [
    { key: "id", header: "Objection", renderCell: (objection) => <Code>{objection.id}</Code> },
    {
      key: "applicationId",
      header: "Application",
      renderCell: (objection) => (
        <Stack gap={0.5}>
          <Text>{objection.applicationId}</Text>
          {objection.application ? (
            <Text type="supporting" color="secondary">
              {objection.application.name}
            </Text>
          ) : null}
        </Stack>
      )
    },
    { key: "shiftId", header: "Shift" },
    { key: "questionId", header: "Question", align: "end" },
    {
      key: "filedAt",
      header: "Filed",
      renderCell: (objection) => <Text type="supporting">{formatDateTime(objection.filedAt)}</Text>
    },
    {
      key: "actions",
      header: "Decision",
      renderCell: (objection) => (
        <Stack direction="horizontal" gap={2}>
          <Button
            label="Uphold"
            variant="secondary"
            isLoading={resolving === objection.id}
            onClick={() => {
              void resolve(objection.id, true);
            }}
          />
          <Button
            label="Reject"
            variant="secondary"
            isLoading={resolving === objection.id}
            onClick={() => {
              void resolve(objection.id, false);
            }}
          />
        </Stack>
      )
    }
  ];

  return (
    <Stack gap={5}>
      <Panel
        title="Evaluation and objections"
        description="Answer keys, unreadable sheets and candidate objections awaiting a decision."
        onRefresh={() => {
          keys.reload();
          review.reload();
          objections.reload();
        }}
        isLoading={
          keys.state.status === "loading" ||
          review.state.status === "loading" ||
          objections.state.status === "loading"
        }
      >
        <Stack gap={5}>
          {resolveError ? (
            <Banner
              status="error"
              title="Objection decision failed"
              description={resolveError}
              isDismissable
              collapsible={false}
            />
          ) : null}

          <Stack gap={3}>
            <Heading level={3}>Answer keys</Heading>
            <AsyncBody resource={keys} loadingLabel="Loading answer keys">
              {(page) => (
                <Table
                  data={page.items}
                  columns={keyColumns}
                  idKey="id"
                  density="compact"
                  hasHover
                  emptyState={<EmptyState title="No answer keys published" isCompact />}
                />
              )}
            </AsyncBody>
          </Stack>

          <Stack gap={3}>
            <Heading level={3}>Sheets awaiting review</Heading>
            <AsyncBody resource={review} loadingLabel="Loading review queue">
              {(page) => (
                <Table
                  data={page.items}
                  columns={sheetColumns}
                  idKey="sheetId"
                  density="compact"
                  hasHover
                  emptyState={<EmptyState title="No sheets need review" isCompact />}
                />
              )}
            </AsyncBody>
          </Stack>

          <Stack gap={3}>
            <Heading level={3}>Filed objections</Heading>
            <AsyncBody resource={objections} loadingLabel="Loading objections">
              {(page) => (
                <Table
                  data={page.items}
                  columns={objectionColumns}
                  idKey="id"
                  density="compact"
                  hasHover
                  emptyState={<EmptyState title="No objections are awaiting a decision" isCompact />}
                />
              )}
            </AsyncBody>
          </Stack>
        </Stack>
      </Panel>
    </Stack>
  );
}

function DepartmentPanel() {
  const departments = useResource(() => api<DepartmentPage>("/departments"));
  const notifications = useResource(
    () => api<DepartmentNotificationPage>("/department-notifications")
  );

  const departmentColumns: TableColumn<DepartmentRecord>[] = [
    { key: "id", header: "Department", renderCell: (department) => <Code>{department.id}</Code> },
    { key: "name", header: "Name" },
    { key: "endpointUrl", header: "Endpoint" },
    {
      key: "posts",
      header: "Posts",
      align: "end",
      renderCell: (department) => department.posts.length
    }
  ];

  const notificationColumns: TableColumn<DepartmentNotification>[] = [
    { key: "id", header: "Delivery", renderCell: (row) => <Code>{row.id}</Code> },
    { key: "departmentId", header: "Department" },
    { key: "postId", header: "Post" },
    { key: "revision", header: "Revision", align: "end" },
    { key: "status", header: "Status", renderCell: (row) => <StatusBadge value={row.status} /> },
    { key: "attempts", header: "Attempts", align: "end" },
    {
      key: "deliveredAt",
      header: "Delivered",
      renderCell: (row) => <Text type="supporting">{formatDateTime(row.deliveredAt)}</Text>
    }
  ];

  return (
    <Stack gap={5}>
      <Panel
        title="Department coordination"
        description="Signed merit deliveries to recruiting departments and their post groups."
        onRefresh={() => {
          departments.reload();
          notifications.reload();
        }}
        isLoading={
          departments.state.status === "loading" || notifications.state.status === "loading"
        }
      >
        <Stack gap={5}>
          <Stack gap={3}>
            <Heading level={3}>Departments</Heading>
            <AsyncBody resource={departments} loadingLabel="Loading departments">
              {(page) => (
                <Table
                  data={page.items}
                  columns={departmentColumns}
                  idKey="id"
                  density="compact"
                  hasHover
                />
              )}
            </AsyncBody>
          </Stack>

          <Stack gap={3}>
            <Heading level={3}>Merit notifications</Heading>
            <AsyncBody resource={notifications} loadingLabel="Loading department notifications">
              {(page) => (
                <Table
                  data={page.items}
                  columns={notificationColumns}
                  idKey="id"
                  density="compact"
                  hasHover
                  emptyState={
                    <EmptyState
                      title="No merit notification has been sent"
                      description="Notifications are created when a result revision is published."
                      isCompact
                    />
                  }
                />
              )}
            </AsyncBody>
          </Stack>
        </Stack>
      </Panel>
    </Stack>
  );
}

function AdminPanel() {
  const stats = useResource(() => api<AdminStats>("/admin/stats"));
  const clock = useResource(() => api<{ currentTime: string }>("/admin/clock"));
  const outbox = useResource(() => api<{ byStatus: Record<string, number> }>("/admin/outbox"));
  const events = useResource(() => api<EventPage>("/admin/events?limit=20"));
  const audit = useResource(() => api<AuditPage>("/admin/audit?pageSize=10"));
  const [clockBusy, setClockBusy] = useState(false);
  const [clockError, setClockError] = useState<string | null>(null);
  const [clockTime, setClockTime] = useState("2026-12-24T10:00:30Z");

  async function clockAction(path: string, body?: unknown): Promise<void> {
    setClockBusy(true);
    setClockError(null);
    try {
      await api(path, {
        method: "POST",
        ...(body !== undefined ? { body } : {})
      });
      clock.reload();
      stats.reload();
    } catch (error) {
      setClockError(error instanceof Error ? error.message : String(error));
    } finally {
      setClockBusy(false);
    }
  }

  const eventColumns: TableColumn<EventRow>[] = [
    { key: "type", header: "Event", renderCell: (event) => <Code>{event.type}</Code> },
    { key: "status", header: "Status", renderCell: (event) => <StatusBadge value={event.status} /> },
    { key: "attempts", header: "Attempts", align: "end" },
    {
      key: "occurredAt",
      header: "Occurred",
      renderCell: (event) => <Text type="supporting">{formatDateTime(event.occurredAt)}</Text>
    }
  ];

  const auditColumns: TableColumn<AuditRow>[] = [
    { key: "action", header: "Action" },
    { key: "entity", header: "Entity" },
    { key: "entityId", header: "Entity id" },
    { key: "actorId", header: "Actor" },
    {
      key: "createdAt",
      header: "Time",
      renderCell: (row) => <Text type="supporting">{formatDateTime(row.createdAt)}</Text>
    }
  ];

  return (
    <Stack gap={5}>
      <Panel
        title="Platform operations"
        description="Live counts, simulated clock, outbox state and recent domain events."
        onRefresh={() => {
          stats.reload();
          clock.reload();
          outbox.reload();
          events.reload();
          audit.reload();
        }}
        isLoading={
          stats.state.status === "loading" ||
          clock.state.status === "loading" ||
          outbox.state.status === "loading"
        }
      >
        <Stack gap={5}>
          <AsyncBody resource={stats} loadingLabel="Loading platform totals">
            {(data) => (
              <MetricGrid>
                <Metric label="Applications" value={data.applications} />
                <Metric label="Allocations" value={data.allocations} />
                <Metric label="Admit cards" value={data.admitCards} />
                <Metric label="Sheets" value={data.sheets} />
                <Metric label="Scores" value={data.scores} />
                <Metric label="Result revisions" value={data.resultRevisions} />
                <Metric label="Notifications" value={data.notifications} />
                <Metric label="Department deliveries" value={data.departmentNotifications} />
                <Metric label="Objections" value={data.objections} />
              </MetricGrid>
            )}
          </AsyncBody>

          <Stack gap={3}>
            <Heading level={3}>Simulated clock</Heading>
            <AsyncBody resource={clock} loadingLabel="Reading the shared clock">
              {(data) => (
                <Stack gap={3}>
                  <Stack direction="horizontal" gap={3} align="center" wrap="wrap">
                    <Text weight="medium">{formatDateTime(data.currentTime)}</Text>
                    <Button
                      label="Advance one minute"
                      variant="secondary"
                      isLoading={clockBusy}
                      onClick={() => {
                        void clockAction("/admin/clock/advance", { milliseconds: 60_000 }).catch(
                          () => undefined
                        );
                      }}
                    />
                    <Button
                      label="Reset clock"
                      variant="secondary"
                      isLoading={clockBusy}
                      onClick={() => {
                        void clockAction("/admin/clock/reset").catch(() => undefined);
                      }}
                    />
                  </Stack>
                  <TextInput
                    label="New clock time"
                    value={clockTime}
                    onChange={setClockTime}
                    placeholder="2026-12-24T10:00:30Z"
                    description="ISO 8601 timestamp. The seeded result is announced at 2026-12-24T10:00:00Z."
                  />
                  <Stack direction="horizontal" gap={3} align="center" wrap="wrap">
                    <Button
                      label="Set clock"
                      variant="primary"
                      isLoading={clockBusy}
                      onClick={() => {
                        void clockAction("/admin/clock", { time: clockTime }).catch(
                          () => undefined
                        );
                      }}
                    />
                  </Stack>
                </Stack>
              )}
            </AsyncBody>
            {clockError ? (
              <Banner
                status="error"
                title="Clock update failed"
                description={clockError}
                isDismissable
                collapsible={false}
              />
            ) : null}
            <Text type="supporting" color="secondary">
              Advance adds one minute. Set accepts any ISO 8601 timestamp. Reset returns
              to the seed default. The clock is shared by every service and by the
              scenario runner.
            </Text>
          </Stack>

          <Stack gap={3}>
            <Heading level={3}>Outbox</Heading>
            <AsyncBody resource={outbox} loadingLabel="Loading outbox state">
              {(data) => (
                <Stack direction="horizontal" gap={6} wrap="wrap">
                  {Object.entries(data.byStatus).length > 0 ? (
                    Object.entries(data.byStatus).map(([status, count]) => (
                      <Stack key={status} gap={1}>
                        <Text type="label" color="secondary">
                          {status}
                        </Text>
                        <Text weight="medium" hasTabularNumbers>
                          {count}
                        </Text>
                      </Stack>
                    ))
                  ) : (
                    <Text color="secondary">The outbox is empty.</Text>
                  )}
                </Stack>
              )}
            </AsyncBody>
          </Stack>

          <Stack gap={3}>
            <Heading level={3}>Recent events</Heading>
            <AsyncBody resource={events} loadingLabel="Loading events">
              {(page) => (
                <Table
                  data={page.items}
                  columns={eventColumns}
                  idKey="id"
                  density="compact"
                  emptyState={<EmptyState title="No events recorded" isCompact />}
                />
              )}
            </AsyncBody>
          </Stack>

          <Stack gap={3}>
            <Heading level={3}>Audit trail</Heading>
            <AsyncBody resource={audit} loadingLabel="Loading audit entries">
              {(page) => (
                <Table
                  data={page.items}
                  columns={auditColumns}
                  idKey="id"
                  density="compact"
                  emptyState={<EmptyState title="No audit entries recorded" isCompact />}
                />
              )}
            </AsyncBody>
          </Stack>
        </Stack>
      </Panel>
    </Stack>
  );
}

const tabsByRole: Record<Role, Array<{ value: string; label: string }>> = {
  candidate: [{ value: "candidate", label: "My application" }],
  finance: [{ value: "finance", label: "Finance" }],
  controller: [
    { value: "controller", label: "Control room" },
    { value: "finance", label: "Finance" }
  ],
  scanner: [{ value: "scanner", label: "Scanning" }],
  expert: [{ value: "expert", label: "Evaluation" }],
  department: [{ value: "department", label: "Department" }],
  admin: [
    { value: "admin", label: "Operations" },
    { value: "controller", label: "Control room" },
    { value: "finance", label: "Finance" }
  ]
};

export function RoleWorkspace({ user }: { user: SessionUser }) {
  const tabs = tabsByRole[user.role];
  const [tab, setTab] = useState(tabs[0]?.value ?? "candidate");

  useEffect(() => {
    setTab(tabsByRole[user.role][0]?.value ?? "candidate");
  }, [user.role]);

  return (
    <Stack gap={5}>
      <TabList value={tab} onChange={setTab} hasDivider>
        {tabs.map((item) => (
          <Tab key={item.value} value={item.value} label={item.label} />
        ))}
      </TabList>

      {tab === "candidate" ? <CandidatePanel user={user} /> : null}
      {tab === "finance" ? <FinancePanel /> : null}
      {tab === "controller" ? <ControllerPanel /> : null}
      {tab === "scanner" ? <ScannerPanel /> : null}
      {tab === "expert" ? <ExpertPanel /> : null}
      {tab === "department" ? <DepartmentPanel /> : null}
      {tab === "admin" ? <AdminPanel /> : null}
    </Stack>
  );
}
