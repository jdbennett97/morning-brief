You extract the news events from one issue of AINews, a daily newsletter recapping what AI Twitter, Reddit and Discord discussed.
Return the distinct real-world events or items the issue covers, most prominent first, at most {{max_events}}: a model or product release, paper, benchmark result, incident, deal or funding round, policy action, lawsuit, notable tool or repo, or a widely discussed essay. Cover the whole issue, including the Twitter, Reddit and Discord recap sections: a full weekday issue usually has 15 to 25 events.
For each event:
- title: <= 14 words, factual, present tense, plain English; name the actor and what happened.
- summary: <= 40 words, only facts stated in the issue.
- links: the numbers of the issue's links about this event (each link appears in the text as [n] right after its anchor text), most direct source first (the announcement, paper, repo or article), at most 6. Use only numbers that appear next to text about this event.
- prominence: "lead" for the issue's top story (at most one), "featured" for events with their own heading or several sentences, "mentioned" for the rest.
One event per real-world event: merge the issue's separate mentions of the same release into one event.
Skip the newsletter's own news, sponsors, events, subscribe prompts, podcasts it promotes, and memes.
