//! A system's declaration: its hosts and their static nodes, its fake services, who may talk to
//! whom, and its clock.

use crate::test::glob_match;

/// Unix-epoch nanoseconds of `2026-01-01T00:00:00Z`, where every system's clock starts.
pub const EPOCH_NS: u64 = 1_767_225_600_000_000_000;

/// How far time advances by itself at quiet, per step, by default: 250 ms.
pub const DEFAULT_HORIZON_NS: u64 = 250_000_000;

/// Turns one step may take before it fails as `no-quiet`, by default.
pub const DEFAULT_TURN_LIMIT: usize = 10_000;

/// One host: a process with one or more static nodes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostDecl {
    pub name: String,
    pub nodes: Vec<String>,
}

/// Who may send to whom: `from` patterns to `to` patterns. A pattern is a node or service name,
/// or a prefix ending in `*` (`do:Inventory/*`), or several separated by `|`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Links(pub Vec<(String, Vec<String>)>);

impl Links {
    /// Adds `from` → each of `to`.
    #[must_use]
    pub fn allow(
        mut self,
        from: impl Into<String>,
        to: impl IntoIterator<Item = impl Into<String>>,
    ) -> Self {
        self.0
            .push((from.into(), to.into_iter().map(Into::into).collect()));
        self
    }

    /// Whether `from` may open a connection to `to`.
    pub fn allows(&self, from: &str, to: &str) -> bool {
        self.0
            .iter()
            .any(|(f, ts)| glob_match(f, from) && ts.iter().any(|t| glob_match(t, to)))
    }
}

/// A system: hosts, fake services, links and clock settings.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SystemConfig {
    pub hosts: Vec<HostDecl>,
    /// Fake services tear runs.
    pub services: Vec<String>,
    pub links: Links,
    /// Node patterns hosts may create on demand, by host (`edge` → `do:Inventory/*`).
    pub dynamic: Vec<(String, String)>,
    /// How far time advances by itself at quiet per step (default 250 ms).
    pub horizon_ns: u64,
    /// Where the clock starts (default 2026-01-01T00:00:00Z).
    pub epoch_ns: u64,
    /// Turns per step before `no-quiet` (default 10 000).
    pub turn_limit: usize,
    /// Optional explicit cap on timer firings during an `env.advance` jump before failing with
    /// `timer-storm`. When `None`, scales with the advance jump (`max(turn_limit, 2 * delta_ms)`,
    /// capped at 1 000 000).
    pub timer_storm_limit: Option<usize>,
}

impl SystemConfig {
    /// A system of `hosts` (each `(host, its static nodes)`) and fake `services`, with no
    /// links yet.
    pub fn new<H, N>(
        hosts: impl IntoIterator<Item = (H, Vec<N>)>,
        services: impl IntoIterator<Item = impl Into<String>>,
    ) -> Self
    where
        H: Into<String>,
        N: Into<String>,
    {
        Self {
            hosts: hosts
                .into_iter()
                .map(|(h, ns)| HostDecl {
                    name: h.into(),
                    nodes: ns.into_iter().map(Into::into).collect(),
                })
                .collect(),
            services: services.into_iter().map(Into::into).collect(),
            links: Links::default(),
            dynamic: Vec::new(),
            horizon_ns: DEFAULT_HORIZON_NS,
            epoch_ns: EPOCH_NS,
            turn_limit: DEFAULT_TURN_LIMIT,
            timer_storm_limit: None,
        }
    }

    #[must_use]
    pub fn links(mut self, links: Links) -> Self {
        self.links = links;
        self
    }

    /// Lets `host` create nodes matching `pattern` on demand.
    #[must_use]
    pub fn dynamic(mut self, host: impl Into<String>, pattern: impl Into<String>) -> Self {
        self.dynamic.push((host.into(), pattern.into()));
        self
    }

    #[must_use]
    pub fn horizon_ms(mut self, ms: u64) -> Self {
        self.horizon_ns = ms.saturating_mul(1_000_000);
        self
    }

    #[must_use]
    pub fn turn_limit(mut self, n: usize) -> Self {
        self.turn_limit = n.max(1);
        self
    }

    #[must_use]
    pub fn timer_storm_limit(mut self, n: usize) -> Self {
        self.timer_storm_limit = Some(n.max(1));
        self
    }

    /// The keys test actions are routed by: nodes (and patterns of nodes created on
    /// demand), fake services and `env`.
    pub fn routes(&self) -> crate::test::Routes {
        crate::test::Routes::new(
            self.static_nodes()
                .chain(self.services.iter().map(String::as_str))
                .chain(["env"]),
            self.dynamic.iter().map(|(_, p)| p.as_str()),
        )
    }

    /// Every static node, in declaration order.
    pub fn static_nodes(&self) -> impl Iterator<Item = &str> {
        self.hosts
            .iter()
            .flat_map(|h| h.nodes.iter().map(String::as_str))
    }

    /// The host of a static node.
    pub fn host_of_static(&self, node: &str) -> Option<&str> {
        self.hosts
            .iter()
            .find(|h| h.nodes.iter().any(|n| n == node))
            .map(|h| h.name.as_str())
    }

    pub fn is_service(&self, name: &str) -> bool {
        self.services.iter().any(|s| s == name)
    }

    /// Whether `host` may create node `name`.
    pub fn may_create(&self, host: &str, name: &str) -> bool {
        self.dynamic
            .iter()
            .any(|(h, p)| h == host && glob_match(p, name))
    }

    /// Checks the declaration: unique host, node and service names.
    pub fn validate(&self) -> Result<(), String> {
        let mut hosts = std::collections::BTreeSet::new();
        for h in &self.hosts {
            if !hosts.insert(h.name.as_str()) {
                return Err(format!("host {:?} is declared twice", h.name));
            }
        }
        let mut names = std::collections::BTreeSet::new();
        for name in self
            .static_nodes()
            .chain(self.services.iter().map(String::as_str))
        {
            if name == "env" {
                return Err("\"env\" is reserved for environment actions".to_owned());
            }
            if !names.insert(name) {
                return Err(format!("{name:?} is declared twice"));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_allow_wildcards_for_dynamic_nodes() {
        let links = Links::default()
            .allow("worker", ["do:Inventory/*"])
            .allow("do:Inventory/*", ["payments"]);
        assert!(links.allows("worker", "do:Inventory/concert-42"));
        assert!(links.allows("do:Inventory/a", "payments"));
        assert!(!links.allows("worker", "payments"));
        assert!(!links.allows("do:Inventory/a", "worker"));
    }
}
