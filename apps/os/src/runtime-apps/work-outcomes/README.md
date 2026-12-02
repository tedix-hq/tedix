# Work outcomes

Install the adjacent manifest with `client.js`, `server.js` and this README
as a runtime app in the organization's chosen workspace. Attach a tenant
workspace resource with provider `tedix`, resource type `organization`,
and provider resource ID equal to the owning organization's ID. Use the
`work_outcomes` slot, or change both the manifest setting and grant to use
another slot. A signed-in organization owner or admin with app access can
read the report. The app stores no data and has no write operations.

The report groups settled Attempts by kind of Work, model, tool and effort,
with up to 1,000 groups ordered by largest sample. Success rate is the share
of Attempts settled as succeeded. Rounds average the Attempt number at
success, so 1 is a first try. Person time averages elapsed time from request
creation to resolution for questions, input and handoffs addressed to a
person during an Attempt. The small number below the average counts resolved
requests. The total cost in USD uses recorded or estimated spend. The
fraction below cost shows how many Attempts had spend reported. A dash
marks a missing measurement. Clef picks count Attempts whose recorded
routing choice came from Clef.
