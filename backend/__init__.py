"""Local-only guards for the backend.

DeepEval sends anonymous telemetry to PostHog by default and uploads results
to Confident AI when a Confident API key is present. This app is local only:
turn telemetry off, stop DeepEval from reading .env files on its own, and
drop any Confident API key from the process before DeepEval is imported.
"""
import os

os.environ["DEEPEVAL_TELEMETRY_OPT_OUT"] = "1"
os.environ["DEEPEVAL_TELEMETRY_ENABLED"] = "0"
os.environ["DEEPEVAL_DISABLE_DOTENV"] = "1"
os.environ["DEEPEVAL_UPDATE_WARNING_OPT_IN"] = "0"
os.environ.pop("CONFIDENT_API_KEY", None)
