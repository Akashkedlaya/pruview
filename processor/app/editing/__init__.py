"""Deterministic, non-destructive editing engine (Phase 4).

Executes a validated adjustment recipe against the ORIGINAL photograph
(never a JPEG preview). No AI, no generative operations: every stage is a
documented, deterministic image-processing operation. See pipeline.py for
the processing order."""

ENGINE_VERSION = "pruview-edit-1.0.0"
RECIPE_VERSION = 1
