//! A git staging index driven through the real `git` CLI on an isolated repository.
//!
//! The test edits `note.txt`, stages it, checks the working tree out from the index, and
//! inspects the staged and working contents. Each trial gets a fresh `TempDir` repository, so
//! nothing outside it is touched.
//!
//! `--plant-bug` turns on `same-size-stage`: `Stage` skips `git add` when the file's byte
//! length equals the length it last staged, so an edit of the same size never reaches the
//! index. The oracle catches it: the index must hold the text the test last staged.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::env;
use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use tear_host::{
    expect_eq, g, serve_tests, Choice, Failure, GenDesc, Host, HostCtx, Hosts, Sent, Test,
    TestInfo, World,
};
use tempfile::TempDir;

/// The bug `--plant-bug` turns on.
const BUG: &str = "same-size-stage";

/// The file the repository tracks.
const FILE: &str = "note.txt";

/// The content the repository opens with.
const INITIAL: &str = "base";

/// What the test may do.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum GitAction {
    Edit { text: String },
    Stage,
    CheckoutIndex,
    Inspect,
}

/// What an action replies.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum GitReply {
    Ack,
    Status { staged: String, working: String },
}

/// The oracle: the contents the index and the working tree must hold, updated with each action.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct GitIndexState {
    pub staged: String,
    pub working: String,
}

impl Default for GitIndexState {
    fn default() -> Self {
        Self {
            staged: INITIAL.to_owned(),
            working: INITIAL.to_owned(),
        }
    }
}

/// The repository for one trial.
pub struct GitIndex {
    repo: Option<TempDir>,
    /// The byte length of the content the index last received.
    last_staged_len: usize,
    same_size_stage: bool,
}

impl GitIndex {
    fn open(bug: Option<&str>) -> Result<Self, Failure> {
        let tmp = TempDir::new().map_err(git_error)?;
        let app = Self {
            repo: Some(tmp),
            last_staged_len: INITIAL.len(),
            same_size_stage: bug == Some(BUG),
        };
        app.write(INITIAL)?;
        app.run_git(&["init", "--quiet", "--template="])?;
        app.run_git(&["add", "--", FILE])?;
        Ok(app)
    }

    fn path(&self) -> Result<&Path, Failure> {
        self.repo
            .as_ref()
            .map(TempDir::path)
            .ok_or_else(|| Failure::assert("git", "the repository is not open"))
    }

    fn run_git(&self, args: &[&str]) -> Result<String, Failure> {
        let dir = self.path()?;
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env_clear()
            .env("PATH", env::var_os("PATH").unwrap_or_default())
            .env("HOME", dir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_ATTR_NOSYSTEM", "1")
            .env("LC_ALL", "C")
            .stdin(Stdio::null())
            .output()
            .map_err(git_error)?;
        if !out.status.success() {
            return Err(Failure::assert(
                "git",
                format!(
                    "git {args:?} failed: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ),
            ));
        }
        String::from_utf8(out.stdout).map_err(git_error)
    }

    fn write(&self, text: &str) -> Result<(), Failure> {
        let path = self.path()?.join(FILE);
        fs::write(&path, text).map_err(git_error)
    }

    fn read_worktree(&self) -> Result<String, Failure> {
        let path = self.path()?.join(FILE);
        fs::read_to_string(&path).map_err(git_error)
    }

    fn read_index(&self) -> Result<String, Failure> {
        let spec = format!(":{FILE}");
        self.run_git(&["show", &spec])
    }

    fn status(&self) -> Result<GitReply, Failure> {
        Ok(GitReply::Status {
            staged: self.read_index()?,
            working: self.read_worktree()?,
        })
    }

    fn has_index_lock(&self) -> bool {
        self.repo
            .as_ref()
            .is_some_and(|repo| repo.path().join(".git/index.lock").exists())
    }
}

fn git_error(e: impl std::fmt::Display) -> Failure {
    Failure::assert("git", e.to_string())
}

/// Edits to draw from: two named texts and a random short one.
fn edit_gen() -> GenDesc {
    let edit = |text: &str| {
        g::object([
            ("kind", g::constant("edit")),
            ("text", g::constant(text.to_owned())),
        ])
    };
    g::one_of([
        edit("alpha"),
        edit("beta"),
        g::object([
            ("kind", g::constant("edit")),
            ("text", g::alphanumeric().min_len(1).max_len(6)),
        ]),
    ])
}

/// The git index app a test opens.
struct GitHost;

impl Host for GitHost {
    type App = GitIndex;
    type Action = GitAction;
    type Reply = GitReply;
    type Snap = Value;

    fn open(&self, ctx: &HostCtx) -> Result<GitIndex, Failure> {
        GitIndex::open(ctx.bug.as_deref())
    }

    fn act(
        &self,
        app: &mut GitIndex,
        action: GitAction,
        _ctx: &HostCtx,
    ) -> Result<GitReply, Failure> {
        match action {
            GitAction::Edit { text } => {
                app.write(&text)?;
                Ok(GitReply::Ack)
            }
            GitAction::Stage => {
                let len = app.read_worktree()?.len();
                // Planted stat-cache bug: skips git add when the size matches the last staged one.
                if !(app.same_size_stage && len == app.last_staged_len) {
                    app.run_git(&["add", "--", FILE])?;
                    app.last_staged_len = len;
                }
                Ok(GitReply::Ack)
            }
            GitAction::CheckoutIndex => {
                app.run_git(&["checkout", "--", FILE])?;
                Ok(GitReply::Ack)
            }
            GitAction::Inspect => app.status(),
        }
    }

    fn observe(&self, app: &GitIndex, _ctx: &HostCtx) -> Option<Value> {
        match app.status() {
            Ok(GitReply::Status { staged, working }) => {
                Some(json!({ "staged": staged, "working": working }))
            }
            _ => Some(Value::Null),
        }
    }
}

struct GitTest;

impl Test for GitTest {
    type State = GitIndexState;
    type Action = GitAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "git-index".to_owned(),
            description: Some(
                "a git staging index driven through the real git CLI on an isolated repository"
                    .to_owned(),
            ),
            max_steps: Some(8),
            bug: Some(BUG.to_owned()),
            services: None,
            hosts: vec!["git".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("git", GitHost)
    }

    fn state(&self) -> GitIndexState {
        GitIndexState::default()
    }

    fn choices(&self, w: &World<'_, GitIndexState>) -> Vec<Choice<GitAction>> {
        let app = w.app::<GitIndex>("git");
        let mut out = vec![
            Choice::generated("edit", edit_gen()).weight(3),
            Choice::exact(GitAction::Inspect).weight(2),
        ];
        // Staging and checking out only change something while the index and the working tree
        // disagree; the choice reads the real repository to know.
        match app.status() {
            Ok(GitReply::Status { staged, working }) if staged == working => {}
            Ok(_) | Err(_) => {
                out.push(Choice::exact(GitAction::Stage).weight(2));
                out.push(Choice::exact(GitAction::CheckoutIndex));
            }
        }
        out
    }

    fn act(&self, w: &mut World<'_, GitIndexState>, action: GitAction) -> Result<(), Failure> {
        match &action {
            GitAction::Edit { text } => w.state.working.clone_from(text),
            GitAction::Stage => w.state.staged.clone_from(&w.state.working),
            GitAction::CheckoutIndex => w.state.working.clone_from(&w.state.staged),
            GitAction::Inspect => {}
        }
        w.send("git", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, GitIndexState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let app = w.app::<GitIndex>("git");
        match sent.decode::<GitAction>()? {
            GitAction::Inspect => {
                expect_eq!(
                    "reply",
                    reply,
                    json!(GitReply::Status {
                        staged: w.state.staged.clone(),
                        working: w.state.working.clone(),
                    })
                );
            }
            _ => expect_eq!("ack", reply, json!(GitReply::Ack)),
        }
        // The index and the tree must already agree when the reply arrives.
        expect_eq!("index", app.read_index()?, w.state.staged);
        expect_eq!("worktree", app.read_worktree()?, w.state.working);
        Ok(())
    }

    fn check(&self, w: &World<'_, GitIndexState>) -> Result<(), Failure> {
        let app = w.app::<GitIndex>("git");
        expect_eq!("index", app.read_index()?, w.state.staged);
        expect_eq!("worktree", app.read_worktree()?, w.state.working);
        if app.has_index_lock() {
            return Err(Failure::assert(
                "no-index-lock",
                ".git/index.lock is left behind at quiet",
            ));
        }
        Ok(())
    }
}

fn main() {
    let tests: Vec<Box<dyn tear_host::ErasedTest>> = vec![Box::new(GitTest)];
    if let Err(err) = serve_tests(tests) {
        eprintln!("git-index host error: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opened(bug: Option<&str>) -> GitIndex {
        GitHost
            .open(&HostCtx {
                seed: 0,
                bug: bug.map(str::to_owned),
                ..HostCtx::default()
            })
            .expect("a fresh repository")
    }

    fn act(app: &mut GitIndex, action: GitAction) -> GitReply {
        GitHost
            .act(app, action, &HostCtx::default())
            .expect("a git action")
    }

    fn edit(text: &str) -> GitAction {
        GitAction::Edit {
            text: text.to_owned(),
        }
    }

    #[test]
    fn open_stages_the_initial_file() {
        let app = opened(None);
        assert_eq!(app.read_index().unwrap(), INITIAL);
        assert_eq!(app.read_worktree().unwrap(), INITIAL);
    }

    #[test]
    fn stage_and_checkout_move_contents_between_index_and_worktree() {
        let mut app = opened(None);
        assert!(matches!(act(&mut app, edit("changed")), GitReply::Ack));
        assert!(matches!(act(&mut app, GitAction::Stage), GitReply::Ack));
        assert_eq!(app.read_index().unwrap(), "changed");
        assert!(matches!(act(&mut app, edit("other!")), GitReply::Ack));
        assert!(matches!(
            act(&mut app, GitAction::CheckoutIndex),
            GitReply::Ack
        ));
        assert_eq!(app.read_worktree().unwrap(), "changed");
    }

    #[test]
    fn the_fixed_app_stages_an_edit_of_the_same_size() {
        let mut app = opened(None);
        act(&mut app, edit("beta"));
        act(&mut app, GitAction::Stage);
        assert_eq!(app.read_index().unwrap(), "beta");
    }

    #[test]
    fn the_planted_bug_skips_a_same_size_edit() {
        let mut app = opened(Some(BUG));
        act(&mut app, edit("beta"));
        act(&mut app, GitAction::Stage);
        assert_eq!(app.read_index().unwrap(), INITIAL);
    }

    #[test]
    fn inspect_reports_the_index_and_the_working_tree() {
        let mut app = opened(None);
        act(&mut app, edit("changed"));
        assert_eq!(
            act(&mut app, GitAction::Inspect),
            GitReply::Status {
                staged: INITIAL.to_owned(),
                working: "changed".to_owned(),
            }
        );
    }
}
