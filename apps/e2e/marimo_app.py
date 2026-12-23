"""Serve the installed fixture wheel through marimo."""

import marimo

app = marimo.App()


@app.cell
def _():
    import json

    import marimo as mo
    from e2e_widget import SecondBuild, Widget, traffic

    views = int(mo.query_params().get("views", "1"))
    return SecondBuild, Widget, json, mo, traffic, views


@app.cell
def _(mo):
    replace = mo.ui.button(label="Replace first", value=0, on_click=lambda value: value + 1)
    join = mo.ui.button(label="Open others", value=0, on_click=lambda value: value + 1)
    report = mo.ui.button(label="Report", value=0, on_click=lambda value: value + 1)
    mo.hstack([replace, join, report])
    return join, replace, report


@app.cell
def _(Widget, mo, replace):
    first = Widget(label=f"first-{replace.value}")
    mo.vstack([first])
    return (first,)


@app.cell
def _(SecondBuild, Widget, join, mo, views):
    # marimo binds the models of one run in any order. A staged run opens these
    # after first has rendered, so that first carries the initial load.
    mo.stop("staged" in mo.query_params() and not join.value)
    others = [Widget(label=f"other-{index}") for index in range(views - 1)]
    second_build = SecondBuild(label="second-build")
    mo.vstack([*others, second_build])
    return others, second_build


@app.cell
def _(first, json, mo, others, report, second_build, traffic):
    mo.stop(not report.value)
    mo.md(
        "REPORT "
        + json.dumps(
            {
                "first": traffic([first]),
                "others": traffic(others),
                "second_build": traffic([second_build]),
                "states": [w.bundle_status["state"] for w in [first, *others, second_build]],
            }
        )
    )
    return


if __name__ == "__main__":
    # marimo serves each session in a thread. Import the widget stack first, since
    # sessions that import it at the same time can deadlock.
    import e2e_widget  # noqa: F401
    import uvicorn

    server = marimo.create_asgi_app().with_app(path="", root=__file__).build()
    uvicorn.run(server, host="127.0.0.1", port=27356, log_level="warning")
