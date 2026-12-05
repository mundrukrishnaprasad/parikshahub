import { AppShell } from "@astryxdesign/core/AppShell";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Code } from "@astryxdesign/core/Code";
import { Divider } from "@astryxdesign/core/Divider";
import { Grid } from "@astryxdesign/core/Grid";
import { Heading } from "@astryxdesign/core/Heading";
import { Layout, LayoutContent } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { Stack } from "@astryxdesign/core/Stack";
import { Table, type TableColumn } from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useState } from "react";
import {
  api,
  formatDateTime,
  getStoredUser,
  login,
  logout,
  type PublicResult,
  type SessionUser,
  type VerificationResult
} from "./api";
import { RoleWorkspace } from "./workspace";

const DEMO_PASSWORD = "pariksha123";

const demoAccounts: Array<{ role: string; name: string; email: string }> = [
  { role: "Candidate", name: "Demo Candidate", email: "candidate@parikshahub.local" },
  { role: "Finance", name: "Finance Officer", email: "finance@parikshahub.local" },
  { role: "Controller", name: "Controller of Examinations", email: "controller@parikshahub.local" },
  { role: "Scanner", name: "Scanning Agency", email: "scanner@parikshahub.local" },
  { role: "Expert", name: "Subject Expert", email: "expert@parikshahub.local" },
  { role: "Department", name: "Revenue Department User", email: "department@parikshahub.local" },
  { role: "Admin", name: "Platform Admin", email: "admin@parikshahub.local" }
];

type AsyncState<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; data: T }
  | { status: "error"; message: string };

function ResultLookup() {
  const [applicationId, setApplicationId] = useState("app_0001");
  const [dateOfBirth, setDateOfBirth] = useState("1991-02-02");
  const [state, setState] = useState<AsyncState<PublicResult>>({ status: "idle" });

  async function lookup(): Promise<void> {
    if (!dateOfBirth.trim()) {
      setState({ status: "error", message: "Enter the date of birth." });
      return;
    }
    setState({ status: "loading" });
    try {
      const query = `?dob=${encodeURIComponent(dateOfBirth.trim())}`;
      const result = await api<PublicResult>(
        `/public/results/${encodeURIComponent(applicationId.trim())}${query}`,
        { token: null }
      );
      setState({ status: "ready", data: result });
    } catch (error) {
      setState({
        status: "error",
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }

  return (
    <Card padding={5} elevation="low">
      <Stack gap={4}>
        <Stack gap={1}>
          <Heading level={2}>Check a result</Heading>
          <Text color="secondary">
            Public result lookup by application id and date of birth.
          </Text>
        </Stack>
        <Divider />
        <Stack gap={3}>
          <TextInput
            label="Application id"
            value={applicationId}
            onChange={setApplicationId}
            placeholder="app_0001"
            isRequired
          />
          <TextInput
            label="Date of birth"
            value={dateOfBirth}
            onChange={setDateOfBirth}
            placeholder="1991-02-02"
            description="Required. Format: YYYY-MM-DD."
            isRequired
          />
          <Stack direction="horizontal" gap={3} align="center" wrap="wrap">
            <Button
              label="Look up result"
              variant="primary"
              isLoading={state.status === "loading"}
              onClick={() => {
                void lookup();
              }}
            />
            {state.status === "ready" ? (
              <Badge label={`Revision ${state.data.revision}`} variant="info" />
            ) : null}
          </Stack>
        </Stack>

        {state.status === "error" ? (
          <Banner
            status="warning"
            title="Result is not available"
            description={state.message}
            collapsible={false}
          />
        ) : null}

        {state.status === "ready" ? (
          <Stack gap={2}>
            <Heading level={3}>{state.data.candidateName}</Heading>
            <List listStyle="none" density="compact">
              <ListItem label={`Application: ${state.data.applicationId}`} />
              <ListItem label={`Rank: ${state.data.rank}`} />
              <ListItem label={`Normalised marks: ${state.data.normalisedMarks}`} />
              <ListItem label={`Raw marks: ${state.data.rawMarks}`} />
              <ListItem label={`Wrong answers: ${state.data.wrong}`} />
              <ListItem label={`Shift: ${state.data.shiftId}`} />
              <ListItem label={`Announced: ${formatDateTime(state.data.announcedAt)}`} />
            </List>
          </Stack>
        ) : null}
      </Stack>
    </Card>
  );
}

function AdmitCardVerification() {
  const [token, setToken] = useState("");
  const [state, setState] = useState<AsyncState<VerificationResult>>({ status: "idle" });

  async function verify(): Promise<void> {
    setState({ status: "loading" });
    try {
      const result = await api<VerificationResult>(
        `/public/verify?token=${encodeURIComponent(token.trim())}`,
        { token: null }
      );
      setState({ status: "ready", data: result });
    } catch (error) {
      setState({
        status: "error",
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }

  return (
    <Card padding={5} elevation="low">
      <Stack gap={4}>
        <Stack gap={1}>
          <Heading level={2}>Verify an admit card</Heading>
          <Text color="secondary">
            Scan the QR code on an admit card or paste its token. Verification checks the
            signature and current card state.
          </Text>
        </Stack>
        <Divider />
        <TextInput
          label="QR token"
          value={token}
          onChange={setToken}
          placeholder="admit_card_id.signature"
          isRequired
        />
        <Stack direction="horizontal" gap={3} align="center">
          <Button
            label="Verify card"
            variant="primary"
            isLoading={state.status === "loading"}
            onClick={() => {
              void verify();
            }}
          />
        </Stack>

        {state.status === "error" ? (
          <Banner
            status="error"
            title="Verification failed"
            description={state.message}
            collapsible={false}
          />
        ) : null}

        {state.status === "ready" ? (
          <Stack gap={3}>
            <Stack direction="horizontal" gap={2} align="center">
              <Text weight="medium">Card state</Text>
              <Badge
                label={state.data.status}
                variant={state.data.status === "valid" ? "success" : "error"}
              />
            </Stack>
            <List listStyle="none" density="compact">
              <ListItem label={`Candidate: ${state.data.candidateName ?? "Not available"}`} />
              <ListItem label={`Centre: ${state.data.centreName ?? "Not available"}`} />
              <ListItem label={`Shift: ${state.data.shiftId ?? "Not available"}`} />
              <ListItem label={`Seat: ${state.data.seatNumber ?? "Not available"}`} />
              <ListItem label={`Card version: ${state.data.version ?? "Not available"}`} />
              <ListItem label={`Issued: ${formatDateTime(state.data.issuedAt)}`} />
            </List>
          </Stack>
        ) : null}
      </Stack>
    </Card>
  );
}

function StaffSignIn({ onSignedIn }: { onSignedIn: (user: SessionUser) => void }) {
  const [email, setEmail] = useState("admin@parikshahub.local");
  const [password, setPassword] = useState(DEMO_PASSWORD);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingEmail, setPendingEmail] = useState<string | null>(null);

  async function signIn(nextEmail: string, nextPassword: string): Promise<void> {
    setBusy(true);
    setError(null);
    setPendingEmail(nextEmail);
    try {
      const session = await login(nextEmail, nextPassword);
      onSignedIn(session.user);
    } catch (loginError) {
      setError(loginError instanceof Error ? loginError.message : String(loginError));
    } finally {
      setBusy(false);
      setPendingEmail(null);
    }
  }

  const accountColumns: TableColumn<{ role: string; name: string; email: string }>[] = [
    { key: "role", header: "Role" },
    { key: "name", header: "Name" },
    { key: "email", header: "Email" },
    {
      key: "action",
      header: "",
      renderCell: (account) => (
        <Button
          label="Sign in"
          variant="secondary"
          isLoading={busy && pendingEmail === account.email}
          onClick={() => {
            void signIn(account.email, DEMO_PASSWORD);
          }}
        />
      )
    }
  ];

  return (
    <Stack gap={4}>
      <Card padding={5} elevation="low">
        <Stack gap={4}>
          <Stack gap={1}>
            <Heading level={2}>Staff sign in</Heading>
            <Text color="secondary">
              Role determines the workspace and the actions you can perform.
            </Text>
          </Stack>
          <Divider />
          <TextInput
            label="Email"
            value={email}
            onChange={setEmail}
            type="email"
            autoComplete="username"
            isRequired
          />
          <TextInput
            label="Password"
            value={password}
            onChange={setPassword}
            type="password"
            autoComplete="current-password"
            isRequired
          />
          {error ? (
            <Banner
              status="error"
              title="Sign in failed"
              description={error}
              isDismissable
              collapsible={false}
            />
          ) : null}
          <Stack direction="horizontal" gap={3} align="center" wrap="wrap">
            <Button
              label="Sign in"
              variant="primary"
              isLoading={busy && pendingEmail === null}
              onClick={() => {
                void signIn(email, password);
              }}
            />
            <Text type="supporting" color="secondary">
              Demo password: <Code>{DEMO_PASSWORD}</Code>
            </Text>
          </Stack>
        </Stack>
      </Card>

      <Card padding={5} elevation="low">
        <Stack gap={4}>
          <Stack gap={1}>
            <Heading level={2}>Demo accounts</Heading>
            <Text color="secondary">
              Every seeded role has its own view. Signing in here uses the demo password.
            </Text>
          </Stack>
          <Divider />
          <Table
            data={demoAccounts}
            columns={accountColumns}
            idKey="email"
            density="compact"
            hasHover
          />
        </Stack>
      </Card>
    </Stack>
  );
}

export default function App() {
  const [user, setUser] = useState<SessionUser | null>(() => getStoredUser());

  function handleSignedIn(nextUser: SessionUser): void {
    setUser(nextUser);
  }

  function handleSignOut(): void {
    logout();
    setUser(null);
  }

  return (
    <AppShell height="fill">
      <Layout
        contentWidth={1160}
        height="auto"
        content={
          <LayoutContent padding={6} isScrollable={false}>
            <Stack gap={6}>
              <Stack
                direction="horizontal"
                gap={4}
                justify="between"
                align={user ? "center" : "start"}
                wrap="wrap"
              >
                <Stack gap={2}>
                  <Text type="label" color="accent">
                    Saptagiri State Recruitment Board
                  </Text>
                  <Heading level={1} type="display-2">
                    ParikshaHub
                  </Heading>
                  <Text type="large" color="secondary">
                    Applications, fees, centre allocation, admit cards, scanning, scoring,
                    objections and result publication in one auditable platform.
                  </Text>
                </Stack>
                {user ? (
                  <Stack direction="horizontal" gap={3} align="center" wrap="wrap">
                    <Stack gap={0.5}>
                      <Text weight="medium">{user.name}</Text>
                      <Text type="supporting" color="secondary">
                        {user.email}
                      </Text>
                    </Stack>
                    <Badge label={user.role} variant="info" />
                    <Button label="Sign out" variant="secondary" onClick={handleSignOut} />
                  </Stack>
                ) : null}
              </Stack>

              {user ? (
                <RoleWorkspace user={user} />
              ) : (
                <Stack gap={5}>
                  <Grid columns={{ minWidth: 340, max: 2 }} gap={4}>
                    <Stack gap={4}>
                      <ResultLookup />
                      <AdmitCardVerification />
                    </Stack>
                    <StaffSignIn onSignedIn={handleSignedIn} />
                  </Grid>

                  <Card padding={5} elevation="low">
                    <Stack gap={3}>
                      <Heading level={2}>What this build covers</Heading>
                      <Text color="secondary">
                        The platform runs as a monorepo of Express services behind an API
                        gateway, with PostgreSQL, Redis, RabbitMQ and S3-compatible storage.
                        Every public action is idempotent, queued work survives worker
                        crashes, and result publication is gated by explicit readiness checks.
                      </Text>
                      <List listStyle="disc" density="compact">
                        <ListItem label="Payment callbacks are deduplicated and safe to replay." />
                        <ListItem label="Allocation is capacity-safe, preference-ordered and deterministic." />
                        <ListItem label="Admit cards carry signed QR tokens and versioned invalidation." />
                        <ListItem label="Scanning resumes after failure; corrupt sheets are isolated for review." />
                        <ListItem label="Scoring, key revisions and objections retain a full audit history." />
                        <ListItem label="Result publication honours the announced minute for every reader." />
                      </List>
                    </Stack>
                  </Card>
                </Stack>
              )}

              <Stack gap={2}>
                <Divider />
                <Text type="supporting" color="secondary">
                  Local development build. Seeded data is fictional and the clock is simulated.
                </Text>
              </Stack>
            </Stack>
          </LayoutContent>
        }
      />
    </AppShell>
  );
}
