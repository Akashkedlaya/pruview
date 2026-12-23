"""Key validation: historical-collection photos (Phase 8.1) may only be read
for validation, never used as a source for previews or edits."""
import pytest

from app import errors, storage


def test_historical_key_accepted_for_validation_only():
    storage.validate_keys("3/historical/7/originals/p42.jpg", None)
    with pytest.raises(errors.ProcessingError):
        storage.validate_keys("3/historical/7/originals/p42.jpg", "3/7/previews/x.jpg")
    with pytest.raises(errors.ProcessingError):
        storage.validate_edit_keys("3/historical/7/originals/p42.jpg", "3/7/edited-previews/1/v1.jpg")


@pytest.mark.parametrize("key", [
    "3/historical/7/archives/123e4567-e89b-12d3-a456-426614174000.zip",
    "3/historical/7/originals/../x.jpg",
    "3/historical/x/originals/p1.jpg",
    "historical/7/originals/p1.jpg",
    "3/historical/7/originals/p1.jpg/../../y",
])
def test_other_historical_keys_rejected(key):
    with pytest.raises(errors.ProcessingError):
        storage.validate_keys(key, None)
