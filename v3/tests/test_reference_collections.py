import pytest

from test_conversation import conversation_client, reference_db
from test_official_examples import pack
from test_reference_pagination import create_example


ENDPOINT = "/api/v3/reference-examples"


@pytest.mark.parametrize("collection, expected_titles", [
    ("reference", ["official example", "research example"]),
    ("mine", ["missing origin", "null origin", "empty origin", "legacy example",
              "grok_dump", "upload", "gallery_keep", "session_pin"]),
])
def test_collection_filters_before_pagination_and_keeps_total_constant(
        conversation_client, tmp_path, collection, expected_titles):
    client, _ = conversation_client
    store = client.app.state.example_store
    store.official.install(pack(tmp_path / "official-source", title="official example"))
    create_example(store, "research example", origin="research_import")
    for origin in ("session_pin", "gallery_keep", "upload", "grok_dump"):
        create_example(store, origin, origin=origin)
    create_example(store, "legacy example", origin="old_import")
    create_example(store, "empty origin", origin="")
    create_example(store, "null origin", origin=None)
    missing = create_example(store, "missing origin")
    with store.connect() as db:
        db.execute("UPDATE examples SET payload_json=json_remove(payload_json,'$.origin') WHERE id=?",
                   (missing["id"],))

    titles = []
    cursor = None
    for index in range(len(expected_titles)):
        params = {"collection": collection, "limit": 1}
        if cursor:
            params["cursor"] = cursor
        response = client.get(ENDPOINT, params=params)
        assert response.status_code == 200, response.text
        page = response.json()
        assert page["total"] == len(expected_titles)
        assert len(page["items"]) == 1
        titles.append(page["items"][0]["title"])
        cursor = page["next_cursor"]
        assert bool(cursor) == (index < len(expected_titles) - 1)
    assert titles == expected_titles
    assert client.get(ENDPOINT).json()["total"] == 10


@pytest.mark.parametrize("collection, origin, outside_origin", [
    ("reference", "research_import", "gallery_keep"),
    ("mine", "gallery_keep", "research_import"),
])
def test_collection_combines_with_all_catalog_filters(
        conversation_client, collection, origin, outside_origin):
    client, _ = conversation_client
    store = client.app.state.example_store
    expected = create_example(store, "needle exact", origin=origin)
    create_example(store, "needle outside collection", origin=outside_origin)
    create_example(store, "needle wrong model", origin=origin, model="other")
    create_example(store, "needle wrong artist", origin=origin, artist="other")
    create_example(store, "needle wrong dependency", origin=origin, dependency="none")
    create_example(store, "needle wrong content", origin=origin, content="explicit")
    create_example(store, "different text", origin=origin)
    params = {"collection": collection, "q": "needle", "origin": origin,
              "model": "anima_base_v1", "artist": "@Sample Artist",
              "lora_dependency": "lora", "content": "safe", "limit": 1}

    response = client.get(ENDPOINT, params=params)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["total"] == 1
    assert [item["id"] for item in result["items"]] == [expected["id"]]
    assert result["next_cursor"] is None

    params["origin"] = outside_origin
    empty = client.get(ENDPOINT, params=params).json()
    assert empty["total"] == 0
    assert empty["items"] == [] and empty["next_cursor"] is None


@pytest.mark.parametrize("source, target", [
    ("reference", "mine"), ("mine", "reference"),
    (None, "reference"), (None, "mine"),
    ("reference", None), ("mine", None),
])
def test_cursor_cannot_be_reused_across_collections(conversation_client, tmp_path, source, target):
    client, _ = conversation_client
    store = client.app.state.example_store
    store.official.install(pack(tmp_path / "official-source"))
    create_example(store, "research example", origin="research_import")
    create_example(store, "first upload")
    create_example(store, "second upload")
    params = {"limit": 1}
    if source:
        params["collection"] = source
    first = client.get(ENDPOINT, params=params).json()
    assert first["next_cursor"]
    params = {"limit": 1, "cursor": first["next_cursor"]}
    if target:
        params["collection"] = target

    response = client.get(ENDPOINT, params=params)

    assert response.status_code == 409, response.text
    assert "reference_version_conflict" in response.text


def test_collection_query_rejects_unknown_values(conversation_client):
    client, _ = conversation_client
    assert client.get(ENDPOINT, params={"collection": "other"}).status_code == 422
