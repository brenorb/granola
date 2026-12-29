export const title = "What if a refresh request arrives during a read?";
export const state = ({ s }) =>
  s.refresh === "reading"
    ? s.dirty
      ? "Another refresh requested"
      : "Reading the book"
    : s.refresh === "scheduled"
      ? s.followupOwed
        ? "Follow-up queued"
        : "Refresh queued"
      : s.book === "loading"
        ? "Waiting for first request"
        : s.book === "error"
          ? "No snapshot available"
          : "Last good book visible";
export const step = (a, f, t) =>
  ({
    RequestRefresh: "Refresh requested",
    StartRead: "Read the relay snapshot",
    EndRead: t.s.followupOwed
      ? "Read succeeds"
      : t.s.book === "error"
        ? "Read fails"
        : f.s.seenBook
          ? "Display last good book"
          : "First read succeeds",
  })[a];
